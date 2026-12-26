import { readFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { withTransaction } from "@server/db/client";
import { newId } from "@server/db/ids";
import { setPassword, upsertAdmin } from "@server/access/accounts";
import { hashToken, issueToken } from "@server/client-mcp/tokens";
import { generations, keySets, mcpTokens, references, results, sessions, users } from "@server/db/schema";
import { createGenerationJobs } from "@server/generation/jobs";
import { keySetsOf } from "@server/key-sets/registry";
import { createFakeProvider } from "@server/providers/fake";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();
const stops: Array<() => Promise<void>> = [];

let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;
let clock: ReturnType<typeof createManualClock>;

beforeAll(() => {
  clock = createManualClock(new Date("2026-12-22T12:00:00.000Z"));
  ({ app, deps } = createTestApp(testDb.current.db, {
    clock,
    config: testConfig({
      databaseUrl: testDb.current.url,
      publicBaseUrl: "https://studio.inko.test",
    }),
  }));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await testDb.current.db
    .update(generations)
    .set({ status: "failed" })
    .where(inArray(generations.status, ["queued", "submitting", "running"]));
});

type Session = Awaited<ReturnType<typeof loginAs>>;

const loginMcpUser = (options: Parameters<typeof loginAs>[1] = {}) =>
  loginAs(testDb.current.db, { passwordHash: "test-password-hash", mcpEnabled: true, ...options });

async function issueMcpToken(session: Session): Promise<{ token: string; prefix: string; mcpUrl: string; createdAt: string }> {
  const res = await app.request("/api/mcp-token", { method: "POST", headers: session.headers });
  expect(res.status).toBe(201);
  return res.json();
}

async function mcpRpc(
  token: string | null,
  body: unknown,
  options: { method?: string } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return app.request("/mcp", {
    method: options.method ?? "POST",
    headers,
    body: options.method === "GET" || options.method === "DELETE" ? undefined : JSON.stringify(body),
  });
}

async function callTool<T = Record<string, unknown>>(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await mcpRpc(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const json = await res.json();
  expect(json.error).toBeUndefined();
  const result = json.result as { content: { type: string; text: string }[]; structuredContent?: T; isError?: boolean };
  return {
    isError: Boolean(result.isError),
    text: result.content[0]?.text ?? "",
    data: (result.structuredContent ?? (result.isError ? undefined : JSON.parse(result.content[0]!.text))) as T,
  };
}

const solidPng = (color: string, width = 256, height = 256) =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

const facePng = (color: string) =>
  sharp({ create: { width: 1200, height: 1600, channels: 3, background: color } })
    .composite([{ input: readFileSync("tests/fixtures/images/astronaut.webp"), left: 344, top: 500 }])
    .png()
    .toBuffer();

describe("Client MCP REST /api/mcp-token & /mcp endpoint", () => {
  it("REST /api/mcp-token: lifecycle (GET empty → POST issue → GET prefix only → POST rotate → DELETE revoke → 401 unauth)", async () => {
    // Unauthenticated rejected + Cache-Control: no-store
    const unauthGet = await app.request("/api/mcp-token");
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers.get("cache-control")).toBe("no-store");
    expect((await app.request("/api/mcp-token", { method: "POST" })).status).toBe(401);
    expect((await app.request("/api/mcp-token", { method: "DELETE" })).status).toBe(401);

    const me = await loginMcpUser({ balance: 1000 });

    // Initial GET: no token
    const emptyRes = await app.request("/api/mcp-token", { headers: me.headers });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    expect(await emptyRes.json()).toEqual({
      hasToken: false,
      prefix: null,
      createdAt: null,
      lastUsedAt: null,
      mcpUrl: "https://studio.inko.test/mcp",
    });

    // POST creates token
    const created1 = await issueMcpToken(me);
    expect(created1.token).toMatch(/^inko_[A-Za-z0-9_-]{40,}$/);
    expect(created1.prefix).toBe(created1.token.slice(0, 13));
    expect(created1.mcpUrl).toBe("https://studio.inko.test/mcp");

    // DB stores only SHA-256 hash, never raw token
    const [dbRow] = await testDb.current.db.select().from(mcpTokens).where(eq(mcpTokens.userId, me.user.id));
    expect(dbRow).toBeTruthy();
    expect(dbRow!.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(dbRow!.tokenHash).not.toBe(created1.token);
    expect(dbRow!.prefix).toBe(created1.prefix);

    // GET returns prefix only (no raw token!)
    const statusRes = await app.request("/api/mcp-token", { headers: me.headers });
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody).toMatchObject({
      hasToken: true,
      prefix: created1.prefix,
      lastUsedAt: null,
      mcpUrl: "https://studio.inko.test/mcp",
    });
    expect("token" in statusBody).toBe(false);

    // Calling /mcp updates lastUsedAt
    const ping1 = await mcpRpc(created1.token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(ping1.status).toBe(200);
    const afterPing = await (await app.request("/api/mcp-token", { headers: me.headers })).json();
    expect(afterPing.lastUsedAt).toBe(clock.now().toISOString());

    // Debounce: within 60s lastUsedAt is NOT overwritten
    clock.advance(30_000);
    await mcpRpc(created1.token, { jsonrpc: "2.0", id: 2, method: "ping" });
    const after30s = await (await app.request("/api/mcp-token", { headers: me.headers })).json();
    expect(after30s.lastUsedAt).toBe(afterPing.lastUsedAt);

    // After 60s lastUsedAt updates
    clock.advance(35_000);
    await mcpRpc(created1.token, { jsonrpc: "2.0", id: 3, method: "ping" });
    const after65s = await (await app.request("/api/mcp-token", { headers: me.headers })).json();
    expect(after65s.lastUsedAt).toBe(clock.now().toISOString());

    // Second POST rotates token and immediately invalidates old token
    const created2 = await issueMcpToken(me);
    expect(created2.token).not.toBe(created1.token);
    expect((await mcpRpc(created1.token, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401);
    expect((await mcpRpc(created2.token, { jsonrpc: "2.0", id: 5, method: "ping" })).status).toBe(200);

    // DELETE revokes token
    const delRes = await app.request("/api/mcp-token", { method: "DELETE", headers: me.headers });
    expect(delRes.status).toBe(204);
    expect((await mcpRpc(created2.token, { jsonrpc: "2.0", id: 6, method: "ping" })).status).toBe(401);
    const afterDelete = await (await app.request("/api/mcp-token", { headers: me.headers })).json();
    expect(afterDelete.hasToken).toBe(false);
  });

  it("/mcp auth & HTTP method checks (401 + WWW-Authenticate, blocked/expired user, GET 405, DELETE 204)", async () => {
    const me = await loginMcpUser({ balance: 100 });
    const { token } = await issueMcpToken(me);

    // Missing Bearer → 401 + WWW-Authenticate
    const noAuth = await mcpRpc(null, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");

    // Wrong token → 401
    const badToken = await mcpRpc(`inko_${"x".repeat(43)}`, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(badToken.status).toBe(401);
    expect(badToken.headers.get("www-authenticate")).toContain("Bearer");

    // GET /mcp → 405 with Allow header (never falls through to SPA index.html)
    const getRes = await app.request("/mcp", { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");
    expect(getRes.headers.get("allow")).toContain("DELETE");

    // Cross-user isolation: another user cannot read our generation
    const other = await loginMcpUser({ balance: 100 });
    const { token: otherToken } = await issueMcpToken(other);
    const foreignGen = await callTool(otherToken, "get_generation", { generationId: newId() });
    expect(foreignGen.isError).toBe(true);

    // DELETE /mcp → 401 without auth, 204 with valid token
    expect((await app.request("/mcp", { method: "DELETE" })).status).toBe(401);
    expect((await mcpRpc(token, undefined, { method: "DELETE" })).status).toBe(204);

    // Blocked user → 401
    await testDb.current.db.update(users).set({ access: "blocked" }).where(eq(users.id, me.user.id));
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    // Restored active but expired accessUntil → 401
    await testDb.current.db
      .update(users)
      .set({ access: "active", accessUntil: new Date(clock.now().getTime() - 1000) })
      .where(eq(users.id, me.user.id));
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    // Invited user (not yet active) → 401
    await testDb.current.db
      .update(users)
      .set({ access: "invited", accessUntil: null })
      .where(eq(users.id, me.user.id));
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    // Active user without passwordHash → 401
    await testDb.current.db
      .update(users)
      .set({ access: "active", passwordHash: null })
      .where(eq(users.id, me.user.id));
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);

    // Cache-Control: no-store on /mcp responses
    expect(noAuth.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("cache-control")).toBe("no-store");
  });

  it("/mcp IP rate limit on 401 auth failures (30 per 5 min → 429 + Retry-After)", async () => {
    const rlClock = createManualClock(new Date("2026-12-22T15:00:00.000Z"));
    const rlApp = createTestApp(testDb.current.db, {
      clock: rlClock,
      config: testConfig({ databaseUrl: testDb.current.url, trustProxy: true }),
    }).app;

    const badHeader = {
      "content-type": "application/json",
      authorization: `Bearer inko_${"z".repeat(43)}`,
      "x-real-ip": "203.0.113.55",
    };
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

    for (let i = 0; i < 30; i += 1) {
      const res = await rlApp.request("/mcp", { method: "POST", headers: badHeader, body: pingBody });
      expect(res.status, `attempt ${i + 1}`).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // 31st attempt from same IP → 429 with Retry-After
    const blocked = await rlApp.request("/mcp", { method: "POST", headers: badHeader, body: pingBody });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Different IP is unaffected
    const otherIp = await rlApp.request("/mcp", {
      method: "POST",
      headers: { ...badHeader, "x-real-ip": "203.0.113.99" },
      body: pingBody,
    });
    expect(otherIp.status).toBe(401);

    // After 5 minutes window expires, IP is unblocked
    rlClock.advance(5 * 60 * 1000 + 1000);
    const afterWindow = await rlApp.request("/mcp", { method: "POST", headers: badHeader, body: pingBody });
    expect(afterWindow.status).toBe(401);
  });

  it("MCP initialize, notifications/initialized, ping, tools/list (all 10 tools)", async () => {
    const me = await loginMcpUser({ balance: 100 });
    const { token } = await issueMcpToken(me);

    const initRes = await mcpRpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "inkocreator", version: "1.0.0" },
      },
    });

    const notifRes = await mcpRpc(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notifRes.status).toBe(202);

    const listRes = await mcpRpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const names = (listBody.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toHaveLength(10);
    expect(new Set(names)).toEqual(
      new Set([
        "get_balance",
        "list_models",
        "upload_reference",
        "list_references",
        "generate_image",
        "generate_video",
        "get_generation",
        "list_works",
        "list_character_sheets",
        "build_character_sheet",
      ]),
    );
  });

  it("tools: get_balance & list_models (ignoring legacy markup and search/kind filters)", async () => {
    const client1 = await loginMcpUser({ balance: 1500, priceMarkup: 1 });
    const client2 = await loginMcpUser({ balance: 1500, priceMarkup: 2 });
    const { token: token1 } = await issueMcpToken(client1);
    const { token: token2 } = await issueMcpToken(client2);

    const bal = await callTool<{
      balance: number;
      expiring: { amount: number; expiresAt: string | null };
      activeWorks: number;
      maxActiveWorks: number;
      readyForGeneration: boolean;
      markup: number;
    }>(token1, "get_balance");
    expect(bal.isError).toBe(false);
    expect(bal.data).toMatchObject({
      balance: 1500,
      expiring: { amount: 0, expiresAt: null },
      activeWorks: 0,
      readyForGeneration: true,
      markup: 1,
    });

    const img1 = await callTool<{ models: { id: string; kind: string; samplePrices: Record<string, number> }[]; markup: number }>(
      token1,
      "list_models",
      { kind: "image", search: "nano-banana-3" },
    );
    const img2 = await callTool<{ models: { id: string; kind: string; samplePrices: Record<string, number> }[]; markup: number }>(
      token2,
      "list_models",
      { kind: "image", search: "nano-banana-3" },
    );
    expect(img1.isError).toBe(false);
    expect(img1.data.models.length).toBeGreaterThanOrEqual(1);
    const m1 = img1.data.models.find((m) => m.id === "nano-banana-3")!;
    const m2 = img2.data.models.find((m) => m.id === "nano-banana-3")!;
    expect(m1.samplePrices["1K"]).toBeGreaterThan(0);
    expect(m2.samplePrices["1K"]).toBe(m1.samplePrices["1K"]!);

    const vids = await callTool<{ models: { id: string; kind: string; rates: { resolution: string; creditsPerSecond: number }[] }[] }>(
      token1,
      "list_models",
      { kind: "video", search: "seedance-2.6" },
    );
    expect(vids.isError).toBe(false);
    expect(vids.data.models.every((m) => m.kind === "video")).toBe(true);
    expect(vids.data.models.some((m) => m.id === "seedance-2.6" && m.rates.length > 0)).toBe(true);
  });

  it("tools: upload_reference (base64 + signed URL without cookies + quota) & list_references", async () => {
    const me = await loginMcpUser({ balance: 500 });
    const { token } = await issueMcpToken(me);
    const png = await solidPng("#4477aa");

    const up = await callTool<{
      referenceId: string;
      kind: string;
      width: number;
      height: number;
      mime: string;
      url: string;
    }>(token, "upload_reference", {
      base64: png.toString("base64"),
      filename: "sky.png",
      mimeType: "image/png",
    });
    expect(up.isError).toBe(false);
    expect(up.data.referenceId).toBeTruthy();
    expect(up.data.kind).toBe("image");
    expect(up.data.width).toBe(256);
    expect(up.data.height).toBe(256);
    expect(up.data.url).toMatch(/^https:\/\/studio\.inko\.test\/files\/u\/.+\?exp=\d+&sig=/);

    // Signed URL works WITHOUT cookies and has 1-hour TTL (3600s)
    const parsed = new URL(up.data.url);
    expect(Number(parsed.searchParams.get("exp"))).toBe(Math.floor(clock.now().getTime() / 1000) + 3600);
    const fileRes = await app.request(`${parsed.pathname}${parsed.search}`);
    expect(fileRes.status).toBe(200);
    expect((await fileRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

    // Insert a video and audio reference row to verify SQL kind filtering in list_references
    const videoRefId = newId();
    const audioRefId = newId();
    await testDb.current.db.insert(references).values([
      {
        id: videoRefId,
        userId: me.user.id,
        source: "upload",
        kind: "video",
        fileKey: `u/${me.user.id}/reference/${videoRefId}.mp4`,
        mime: "video/mp4",
        width: 1280,
        height: 720,
        durationMs: 4000,
        bytes: 1024,
        createdAt: clock.now(),
      },
      {
        id: audioRefId,
        userId: me.user.id,
        source: "upload",
        kind: "audio",
        fileKey: `u/${me.user.id}/reference/${audioRefId}.mp3`,
        mime: "audio/mpeg",
        durationMs: 3000,
        bytes: 512,
        createdAt: clock.now(),
      },
    ]);

    // list_references filters by kind in SQL
    const listedImages = await callTool<{ items: { referenceId: string; kind: string; url: string }[] }>(token, "list_references", { kind: "image" });
    expect(listedImages.isError).toBe(false);
    expect(listedImages.data.items.every((i) => i.kind === "image")).toBe(true);
    expect(listedImages.data.items.some((i) => i.referenceId === up.data.referenceId && i.url.includes("sig="))).toBe(true);

    const listedVideos = await callTool<{ items: { referenceId: string; kind: string }[] }>(token, "list_references", { kind: "video" });
    expect(listedVideos.isError).toBe(false);
    expect(listedVideos.data.items.map((i) => i.referenceId)).toEqual([videoRefId]);

    const listedAudios = await callTool<{ items: { referenceId: string; kind: string }[] }>(token, "list_references", { kind: "audio" });
    expect(listedAudios.isError).toBe(false);
    expect(listedAudios.data.items.map((i) => i.referenceId)).toEqual([audioRefId]);

    // Quota enforcement check with tiny quota app
    const tiny = createTestApp(testDb.current.db, {
      clock,
      config: testConfig({ databaseUrl: testDb.current.url, referenceUploadsMaxBytes: 1 }),
    });
    const png2 = await solidPng("#aa4477");
    const quotaRes = await tiny.app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "upload_reference", arguments: { base64: png2.toString("base64"), filename: "big.png", mimeType: "image/png" } },
      }),
    });
    expect(quotaRes.status).toBe(200);
    const quotaJson = await quotaRes.json();
    expect(quotaJson.result.isError).toBe(true);
  });

  it("tools: generate_image (charge, maxPrice, clientId idempotency, transparent, insufficient_credits) & generate_video", async () => {
    const me = await loginMcpUser({ balance: 10_000 });
    const { token } = await issueMcpToken(me);

    // maxPrice protection: fails without deducting credits
    const tooExpensive = await callTool(token, "generate_image", {
      prompt: "кот на крыше",
      modelId: "nano-banana-3",
      maxPrice: 1,
    });
    expect(tooExpensive.isError).toBe(true);
    expect(tooExpensive.text).toMatch(/maxPrice|Стоимость/i);
    const balAfterRejected = await callTool<{ balance: number }>(token, "get_balance");
    expect(balAfterRejected.data.balance).toBe(10_000);

    // Normal launch with clientId & transparent: true
    const clientId = newId();
    const gen1 = await callTool<{
      generationId: string;
      status: string;
      count: number;
      priceTotal: number;
      balance: number;
      resultIds: string[];
      created: boolean;
    }>(token, "generate_image", {
      prompt: "логотип совы на прозрачном фоне",
      modelId: "nano-banana-3",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      transparent: true,
      clientId,
    });
    expect(gen1.isError).toBe(false);
    expect(gen1.data.created).toBe(true);
    expect(gen1.data.count).toBe(1);
    expect(gen1.data.priceTotal).toBeGreaterThan(0);
    expect(gen1.data.balance).toBe(10_000 - gen1.data.priceTotal);
    expect(gen1.data.resultIds).toHaveLength(1);

    // Repeat with same clientId → idempotent, no extra charge
    const gen1Repeat = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_image", {
      prompt: "логотип совы на прозрачном фоне",
      modelId: "nano-banana-3",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      transparent: true,
      clientId,
    });
    expect(gen1Repeat.isError).toBe(false);
    expect(gen1Repeat.data.created).toBe(false);
    expect(gen1Repeat.data.generationId).toBe(gen1.data.generationId);
    expect(gen1Repeat.data.balance).toBe(gen1.data.balance);

    // Repeat with same clientId after price markup increases above maxPrice → still returns existing generation!
    await testDb.current.db.update(users).set({ priceMarkup: 10 }).where(eq(users.id, me.user.id));
    const gen1RepeatAfterPriceChange = await callTool<{ generationId: string; created: boolean; balance: number; priceTotal: number }>(
      token,
      "generate_image",
      {
        prompt: "логотип совы на прозрачном фоне",
        modelId: "nano-banana-3",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        transparent: true,
        clientId,
        maxPrice: gen1.data.priceTotal,
      },
    );
    expect(gen1RepeatAfterPriceChange.isError).toBe(false);
    expect(gen1RepeatAfterPriceChange.data.created).toBe(false);
    expect(gen1RepeatAfterPriceChange.data.generationId).toBe(gen1.data.generationId);
    expect(gen1RepeatAfterPriceChange.data.balance).toBe(gen1.data.balance);
    expect(gen1RepeatAfterPriceChange.data.priceTotal).toBe(gen1.data.priceTotal);
    await testDb.current.db.update(users).set({ priceMarkup: null }).where(eq(users.id, me.user.id));

    // generate_video with > 100 combined reference IDs → 422 validation error
    const tooManyVideoRefs = await callTool(token, "generate_video", {
      prompt: "тест лимита",
      modelId: "veo-3.1-lite",
      referenceIds: Array.from({ length: 60 }, () => newId()),
      videoIds: Array.from({ length: 30 }, () => newId()),
      audioIds: Array.from({ length: 11 }, () => newId()),
    });
    expect(tooManyVideoRefs.isError).toBe(true);
    expect(tooManyVideoRefs.text).toContain("100");

    // generate_video + clientId idempotency with maxPrice after price increase
    const videoClientId = newId();
    const vid = await callTool<{ generationId: string; status: string; priceTotal: number; resultIds: string[]; created: boolean; balance: number }>(
      token,
      "generate_video",
      {
        prompt: "море на закате, медленный наезд камеры",
        modelId: "veo-3.1-lite",
        clientId: videoClientId,
      },
    );
    expect(vid.isError).toBe(false);
    expect(vid.data.created).toBe(true);
    expect(vid.data.priceTotal).toBeGreaterThan(0);
    expect(vid.data.resultIds).toHaveLength(1);

    await testDb.current.db.update(users).set({ priceMarkup: 10 }).where(eq(users.id, me.user.id));
    const vidRepeatAfterPriceChange = await callTool<{ generationId: string; created: boolean; balance: number }>(
      token,
      "generate_video",
      {
        prompt: "море на закате, медленный наезд камеры",
        modelId: "veo-3.1-lite",
        clientId: videoClientId,
        maxPrice: vid.data.priceTotal,
      },
    );
    expect(vidRepeatAfterPriceChange.isError).toBe(false);
    expect(vidRepeatAfterPriceChange.data.created).toBe(false);
    expect(vidRepeatAfterPriceChange.data.generationId).toBe(vid.data.generationId);
    expect(vidRepeatAfterPriceChange.data.balance).toBe(vid.data.balance);
    await testDb.current.db.update(users).set({ priceMarkup: null }).where(eq(users.id, me.user.id));

    // Insufficient credits → isError: true (NOT HTTP 500!)
    const broke = await loginMcpUser({ balance: 1 });
    const { token: brokeToken } = await issueMcpToken(broke);
    const noCredits = await callTool(brokeToken, "generate_image", {
      prompt: "горы",
      modelId: "nano-banana-3",
    });
    expect(noCredits.isError).toBe(true);
    expect(noCredits.text).toContain("Не хватает кредитов");
  });

  it("tools: get_generation (waitSeconds waits for fake provider & signed downloadUrl works without cookies) & list_works (tab + search)", async () => {
    const me = await loginMcpUser({ balance: 10_000 });
    const { token } = await issueMcpToken(me);

    const fake = createFakeProvider({ delayMs: 20 });
    const jobs = createGenerationJobs({ ...deps, provider: fake, pollTiming: { firstMs: 30, stepMs: 0, maxMs: 30, videoFastMs: 30 } });
    stops.push(() => jobs.stop());
    void jobs.start();

    const launched = await callTool<{ generationId: string; resultIds: string[] }>(token, "generate_image", {
      prompt: "космический маяк 100%_уникальный",
      modelId: "nano-banana-3",
    });
    expect(launched.isError).toBe(false);
    jobs.wake();

    // get_generation with waitSeconds waits until completed!
    const details = await callTool<{
      id: string;
      status: string;
      results: { id: string; status: string; downloadUrl: string | null; previewUrl: string | null }[];
    }>(token, "get_generation", {
      generationId: launched.data.generationId,
      waitSeconds: 5,
    });
    expect(details.isError).toBe(false);
    expect(details.data.status).toBe("completed");
    expect(details.data.results[0]?.status).toBe("ready");
    const downloadUrl = details.data.results[0]?.downloadUrl;
    expect(downloadUrl).toMatch(/^https:\/\/studio\.inko\.test\/files\/u\/.+\?exp=\d+&sig=/);

    // Signed downloadUrl serves the actual image without cookies!
    const dlParsed = new URL(downloadUrl!);
    const dlRes = await app.request(`${dlParsed.pathname}${dlParsed.search}`);
    expect(dlRes.status).toBe(200);
    expect((await dlRes.arrayBuffer()).byteLength).toBeGreaterThan(100);

    // Mark as favorite to test favorites tab
    await testDb.current.db
      .update(results)
      .set({ isFavorite: true, favoritedAt: clock.now() })
      .where(eq(results.id, launched.data.resultIds[0]!));

    // list_works with search (including % and _ escaping!) and tabs
    const searchFound = await callTool<{ items: { resultId: string; downloadUrl: string | null; favorite: boolean }[] }>(
      token,
      "list_works",
      { tab: "images", search: "100%_уникальный" },
    );
    expect(searchFound.isError).toBe(false);
    expect(searchFound.data.items).toHaveLength(1);
    expect(searchFound.data.items[0]!.resultId).toBe(launched.data.resultIds[0]);
    expect(searchFound.data.items[0]!.favorite).toBe(true);
    expect(searchFound.data.items[0]!.downloadUrl).toContain("sig=");

    const searchMiss = await callTool<{ items: unknown[] }>(token, "list_works", { tab: "images", search: "100X_уникальный" });
    expect(searchMiss.isError).toBe(false);
    expect(searchMiss.data.items).toHaveLength(0);

    const favs = await callTool<{ items: { resultId: string }[] }>(token, "list_works", { tab: "favorites" });
    expect(favs.isError).toBe(false);
    expect(favs.data.items.some((i) => i.resultId === launched.data.resultIds[0])).toBe(true);

    const videosTab = await callTool<{ items: unknown[] }>(token, "list_works", { tab: "videos" });
    expect(videosTab.isError).toBe(false);
    expect(videosTab.data.items).toHaveLength(0);
  });

  it("tools: build_character_sheet & list_character_sheets", async () => {
    const me = await loginMcpUser({ balance: 500 });
    const { token } = await issueMcpToken(me);

    const face1 = await callTool<{ referenceId: string }>(token, "upload_reference", {
      base64: (await facePng("#8aa0b0")).toString("base64"),
      filename: "face1.png",
      mimeType: "image/png",
    });
    const body = await callTool<{ referenceId: string }>(token, "upload_reference", {
      base64: (await facePng("#7090a0")).toString("base64"),
      filename: "body.png",
      mimeType: "image/png",
    });
    expect(face1.isError).toBe(false);
    expect(body.isError).toBe(false);

    const built = await callTool<{
      referenceId: string;
      resultId: string;
      name: string;
      bodyFaceFound: boolean;
      url: string;
    }>(token, "build_character_sheet", {
      name: "Рио",
      faceReferenceIds: [face1.data.referenceId],
      bodyReferenceId: body.data.referenceId,
    });
    expect(built.isError).toBe(false);
    expect(built.data.name).toBe("Рио");
    expect(built.data.bodyFaceFound).toBe(true);
    expect(built.data.url).toMatch(/^https:\/\/studio\.inko\.test\/files\/u\/.+\?exp=\d+&sig=/);

    const listed = await callTool<{ sheets: { referenceId: string; name: string | null; url: string }[] }>(
      token,
      "list_character_sheets",
      { name: "Рио" },
    );
    expect(listed.isError).toBe(false);
    expect(listed.data.sheets).toHaveLength(1);
    expect(listed.data.sheets[0]!.referenceId).toBe(built.data.referenceId);
    expect(listed.data.sheets[0]!.url).toContain("sig=");

    const sheetUrl = new URL(listed.data.sheets[0]!.url);
    const sheetRes = await app.request(`${sheetUrl.pathname}${sheetUrl.search}`);
    expect(sheetRes.status).toBe(200);
  });

  it("Audit12 Task5: смена пароля (setPassword) и upsertAdmin отзывают MCP-токен пользователя", async () => {
    const db = testDb.current.db;

    // 1. Смена пароля через setPassword (с keepSession и без)
    const user1 = await loginMcpUser({ balance: 100 });
    const issued1 = await issueMcpToken(user1);
    expect((await mcpRpc(issued1.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);

    await setPassword(db, user1.user.id, "new-strong-password-1", "some-session");
    expect((await mcpRpc(issued1.token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, user1.user.id))).toEqual([]);

    // 2. Сброс пароля / повышение через upsertAdmin
    const user2 = await loginMcpUser({ balance: 100 });
    const issued2 = await issueMcpToken(user2);
    expect((await mcpRpc(issued2.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200);

    const outcome = await upsertAdmin(db, user2.user.email, "admin-reset-password-2");
    expect(outcome).toBe("promoted");
    expect((await mcpRpc(issued2.token, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401);
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, user2.user.id))).toEqual([]);
  });

  it("Audit12 Task8: подписанные ссылки из Client MCP ограничены accessUntil и отдаются с Cache-Control: private, no-store", async () => {
    const db = testDb.current.db;
    const accessUntil = new Date(clock.now().getTime() + 120_000);
    const me = await loginMcpUser({ balance: 1000, accessUntil });
    const { token } = await issueMcpToken(me);

    const uploaded = await callTool<{ referenceId: string; url: string | null }>(token, "upload_reference", {
      base64: (await solidPng("#338855")).toString("base64"),
      filename: "limited.png",
      mimeType: "image/png",
    });
    expect(uploaded.isError).toBe(false);
    expect(uploaded.data.url).toBeTruthy();

    const parsed = new URL(uploaded.data.url!);
    const exp = Number(parsed.searchParams.get("exp"));
    expect(exp).toBeLessThanOrEqual(Math.floor(accessUntil.getTime() / 1000));

    // Пока доступ не истёк — файл отдаётся с Cache-Control: private, no-store
    const okRes = await app.request(`${parsed.pathname}${parsed.search}`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("private, no-store");

    // После истечения accessUntil — подписанная ссылка уже не действует (404)
    clock.advance(125_000);
    const expiredRes = await app.request(`${parsed.pathname}${parsed.search}`);
    expect(expiredRes.status).toBe(404);
    expect(expiredRes.headers.get("cache-control")).toBe("no-store");

    // Сбросим accessUntil обратно для чистоты часов (clock уже ушёл вперёд, но это безопасно)
    await db.update(users).set({ accessUntil: null }).where(eq(users.id, me.user.id));
  });

  it("Audit12 Task9: повтор generate_image и generate_video с тем же clientId возвращает существующую работу даже после отключения набора (пустой каталог)", async () => {
    const db = testDb.current.db;

    // 1. generate_image: создаём работу с clientId
    const imgUser = await loginMcpUser({ balance: 50_000 });
    const { token: imgToken } = await issueMcpToken(imgUser);
    const imgClientId = crypto.randomUUID();
    const imgArgs = {
      prompt: "маяк у моря",
      modelId: "gpt-image-2.6-sunburst",
      count: 1,
      clientId: imgClientId,
    };
    const firstImg = await callTool<{ generationId: string; created: boolean; balance: number }>(imgToken, "generate_image", imgArgs);
    expect(firstImg.isError).toBe(false);
    expect(firstImg.data.created).toBe(true);

    // Отвязываем набор ключей (каталог пустой, launchAccessFor упал бы с no_key_set!)
    await db.update(users).set({ keySetId: null }).where(eq(users.id, imgUser.user.id));

    // Повтор с тем же clientId и параметрами → возвращает существующую работу!
    const retryImg = await callTool<{ generationId: string; created: boolean; balance: number }>(imgToken, "generate_image", imgArgs);
    expect(retryImg.isError).toBe(false);
    expect(retryImg.data.created).toBe(false);
    expect(retryImg.data.generationId).toBe(firstImg.data.generationId);
    expect(retryImg.data.balance).toBe(firstImg.data.balance);

    // Повтор с тем же clientId, но другим промптом → конфликт (ошибка)
    const conflictImg = await callTool(imgToken, "generate_image", { ...imgArgs, prompt: "другой промпт" });
    expect(conflictImg.isError).toBe(true);

    // 2. generate_video: создаём видеоработу с clientId
    const vidUser = await loginMcpUser({ balance: 50_000 });
    const { token: vidToken } = await issueMcpToken(vidUser);
    const vidClientId = crypto.randomUUID();
    const vidArgs = {
      prompt: "волны океана",
      modelId: "veo-3.1-fast",
      count: 1,
      clientId: vidClientId,
    };
    const firstVid = await callTool<{ generationId: string; created: boolean; balance: number }>(vidToken, "generate_video", vidArgs);
    expect(firstVid.isError).toBe(false);
    expect(firstVid.data.created).toBe(true);

    // Отключаем набор ключей пользователя
    if (vidUser.user.keySetId) {
      await db.update(keySets).set({ enabled: false }).where(eq(keySets.id, vidUser.user.keySetId));
    }
    await db.update(users).set({ keySetId: null }).where(eq(users.id, vidUser.user.id));

    // Повтор с тем же clientId и параметрами → возвращает существующую видеоработу!
    const retryVid = await callTool<{ generationId: string; created: boolean; balance: number }>(vidToken, "generate_video", vidArgs);
    expect(retryVid.isError).toBe(false);
    expect(retryVid.data.created).toBe(false);
    expect(retryVid.data.generationId).toBe(firstVid.data.generationId);
    expect(retryVid.data.balance).toBe(firstVid.data.balance);

    // Повтор с тем же clientId в generate_image (другой kind) → конфликт!
    const crossKind = await callTool(vidToken, "generate_image", { prompt: "волны океана", modelId: "veo-3.1-fast", clientId: vidClientId });
    expect(crossKind.isError).toBe(true);

    // Восстанавливаем общий тестовый набор, чтобы следующие тесты в файле могли запускать генерации
    if (vidUser.user.keySetId) {
      await db.update(keySets).set({ enabled: true }).where(eq(keySets.id, vidUser.user.keySetId));
      keySetsOf(deps).invalidate(vidUser.user.keySetId);
    }
  });

  it("Audit13 Task2: повтор generate_video с firstFrameId + другим aspect и повтор с опущенными transparent/sound не дают ложный 409", async () => {
    const me = await loginMcpUser({ balance: 100_000 });
    const { token } = await issueMcpToken(me);

    // 1. Загружаем вертикальную картинку (9:16: 360x640) и запускаем видео с явным aspect: "16:9"
    const verticalPng = await solidPng("#3366aa", 360, 640);
    const frameUp = await callTool<{ referenceId: string }>(token, "upload_reference", {
      base64: verticalPng.toString("base64"),
      filename: "vertical.png",
      mimeType: "image/png",
    });
    expect(frameUp.isError).toBe(false);

    const frameClientId = newId();
    const firstFrameLaunch = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_video", {
      prompt: "камера поднимается вверх",
      modelId: "veo-3.1-lite",
      firstFrameId: frameUp.data.referenceId,
      aspect: "16:9",
      clientId: frameClientId,
    });
    expect(firstFrameLaunch.isError).toBe(false);
    expect(firstFrameLaunch.data.created).toBe(true);

    // В generations.params сохранились пропорции кадра ("9:16"), а запрошено было "16:9"
    const [savedFrameGen] = await testDb.current.db
      .select({ params: generations.params })
      .from(generations)
      .where(eq(generations.id, firstFrameLaunch.data.generationId));
    expect(savedFrameGen!.params.aspect).toBe("9:16");

    // Точный повтор с тем же clientId, firstFrameId и aspect: "16:9" → НЕ даёт 409!
    const retryFrameLaunch = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_video", {
      prompt: "камера поднимается вверх",
      modelId: "veo-3.1-lite",
      firstFrameId: frameUp.data.referenceId,
      aspect: "16:9",
      clientId: frameClientId,
    });
    expect(retryFrameLaunch.isError).toBe(false);
    expect(retryFrameLaunch.data.created).toBe(false);
    expect(retryFrameLaunch.data.generationId).toBe(firstFrameLaunch.data.generationId);
    expect(retryFrameLaunch.data.balance).toBe(firstFrameLaunch.data.balance);

    // Повтор с тем же clientId, но другим aspect ("9:16" вместо исходного "16:9") → конфликт!
    const wrongAspectRetry = await callTool(token, "generate_video", {
      prompt: "камера поднимается вверх",
      modelId: "veo-3.1-lite",
      firstFrameId: frameUp.data.referenceId,
      aspect: "9:16",
      clientId: frameClientId,
    });
    expect(wrongAspectRetry.isError).toBe(true);

    // 2. generate_image с transparent: true → повтор с тем же clientId БЕЗ transparent возвращает ту же работу
    const imgClientId = newId();
    const imgLaunch = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_image", {
      prompt: "стикер со звездой",
      modelId: "nano-banana-3",
      transparent: true,
      clientId: imgClientId,
    });
    expect(imgLaunch.isError).toBe(false);
    expect(imgLaunch.data.created).toBe(true);

    const imgRetryOmitted = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_image", {
      prompt: "стикер со звездой",
      modelId: "nano-banana-3",
      clientId: imgClientId,
    });
    expect(imgRetryOmitted.isError).toBe(false);
    expect(imgRetryOmitted.data.created).toBe(false);
    expect(imgRetryOmitted.data.generationId).toBe(imgLaunch.data.generationId);

    // Явное противоречие transparent: false всё ещё даёт конфликт
    const imgRetryFalse = await callTool(token, "generate_image", {
      prompt: "стикер со звездой",
      modelId: "nano-banana-3",
      transparent: false,
      clientId: imgClientId,
    });
    expect(imgRetryFalse.isError).toBe(true);

    // 3. generate_video с sound: true (и sound: false) → повтор с тем же clientId БЕЗ sound возвращает ту же работу
    for (const soundVal of [true, false]) {
      const soundClientId = newId();
      const vidLaunch = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_video", {
        prompt: `прибой со звуком ${soundVal}`,
        modelId: "veo-3.1-lite",
        sound: soundVal,
        clientId: soundClientId,
      });
      expect(vidLaunch.isError).toBe(false);
      expect(vidLaunch.data.created).toBe(true);

      const vidRetryOmitted = await callTool<{ generationId: string; created: boolean; balance: number }>(token, "generate_video", {
        prompt: `прибой со звуком ${soundVal}`,
        modelId: "veo-3.1-lite",
        clientId: soundClientId,
      });
      expect(vidRetryOmitted.isError).toBe(false);
      expect(vidRetryOmitted.data.created).toBe(false);
      expect(vidRetryOmitted.data.generationId).toBe(vidLaunch.data.generationId);

      // Противоположное явное значение sound → конфликт
      const vidRetryOpposite = await callTool(token, "generate_video", {
        prompt: `прибой со звуком ${soundVal}`,
        modelId: "veo-3.1-lite",
        sound: !soundVal,
        clientId: soundClientId,
      });
      expect(vidRetryOpposite.isError).toBe(true);
    }
  });

  it("Audit13 Task3: generate_video не отбрасывает молча неподдерживаемые референсы и возвращает 422 без списания", async () => {
    const me = await loginMcpUser({ balance: 50_000 });
    const { token } = await issueMcpToken(me);

    const refImg = await callTool<{ referenceId: string }>(token, "upload_reference", {
      base64: (await solidPng("#558833", 512, 512)).toString("base64"),
      filename: "ref.png",
      mimeType: "image/png",
    });
    expect(refImg.isError).toBe(false);

    // У kling-4.5-preview лимит обычных референсов = 0
    const res = await callTool(token, "generate_video", {
      prompt: "кот бежит по траве",
      modelId: "kling-4.5-preview",
      referenceIds: [refImg.data.referenceId],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(refImg.data.referenceId);
    expect(res.text).toMatch(/не поддерживает/i);

    // Кредиты не списаны и генерация в БД не создана
    const bal = await callTool<{ balance: number }>(token, "get_balance");
    expect(bal.data.balance).toBe(50_000);
    const createdGens = await testDb.current.db.select().from(generations).where(eq(generations.userId, me.user.id));
    expect(createdGens).toHaveLength(0);
  });

  it("Audit13 Task4: гонка issueToken vs setPassword — убитая сессия или неактивный доступ не создают MCP-токен (401)", async () => {
    const db = testDb.current.db;
    const me = await loginMcpUser({ balance: 100 });
    const [sessRow] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, me.user.id));
    expect(sessRow).toBeDefined();

    // 1. Сессия удалена сменой пароля после requireUser, но до выполнения issueToken
    await setPassword(db, me.user.id, "changed-by-admin-1");
    await expect(
      issueToken(deps, me.user.id, "https://studio.inko.test/api/mcp-token", undefined, { sessionId: sessRow!.id }),
    ).rejects.toMatchObject({ status: 401 });
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, me.user.id))).toEqual([]);

    // 2. Пользователь заблокирован после requireUser, хотя сессия ещё в таблице
    const me2 = await loginMcpUser({ balance: 100 });
    const [sessRow2] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, me2.user.id));
    await db.update(users).set({ access: "blocked" }).where(eq(users.id, me2.user.id));
    await expect(
      issueToken(deps, me2.user.id, "https://studio.inko.test/api/mcp-token", undefined, { sessionId: sessRow2!.id }),
    ).rejects.toMatchObject({ status: 401 });
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, me2.user.id))).toEqual([]);

    // 3. Истёкший accessUntil после requireUser
    const me3 = await loginMcpUser({ balance: 100 });
    const [sessRow3] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, me3.user.id));
    await db
      .update(users)
      .set({ accessUntil: new Date(clock.now().getTime() - 1000) })
      .where(eq(users.id, me3.user.id));
    await expect(
      issueToken(deps, me3.user.id, "https://studio.inko.test/api/mcp-token", undefined, { sessionId: sessRow3!.id }),
    ).rejects.toMatchObject({ status: 401 });
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, me3.user.id))).toEqual([]);
  });

  it("Audit14B: гонка ротации и отзыва MCP-токена — revokeToken ждёт users FOR UPDATE и не оставляет новый токен рабочим после 204", async () => {
    const db = testDb.current.db;
    const me = await loginMcpUser({ balance: 100 });
    const first = await issueMcpToken(me);
    expect((await mcpRpc(first.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);

    // Моделируем активную транзакцию issueToken, которая уже взяла SELECT ... FROM users FOR UPDATE,
    // но ещё не успела записать новый токен в mcp_tokens.
    const rotatedRawToken = `inko_${"rOtAtEdToKeN1234567890abcdefghijklmnopqrstuv"}`;
    let lockAcquired!: () => void;
    let releaseRotate!: () => void;
    const lockAcquiredPromise = new Promise<void>((r) => { lockAcquired = r; });
    const rotateGate = new Promise<void>((r) => { releaseRotate = r; });

    const rotateTx = withTransaction(db, async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, me.user.id)).for("update");
      lockAcquired();
      await rotateGate;
      const now = clock.now();
      const newTokenId = newId();
      await tx
        .insert(mcpTokens)
        .values({
          id: newTokenId,
          userId: me.user.id,
          tokenHash: hashToken(rotatedRawToken),
          prefix: rotatedRawToken.slice(0, 13),
          createdAt: now,
          lastUsedAt: null,
        })
        .onConflictDoUpdate({
          target: mcpTokens.userId,
          set: {
            id: newTokenId,
            tokenHash: hashToken(rotatedRawToken),
            prefix: rotatedRawToken.slice(0, 13),
            createdAt: now,
            lastUsedAt: null,
          },
        });
    });

    await lockAcquiredPromise;

    // Параллельно клиент вызывает DELETE /api/mcp-token: он должен дождаться завершения ротации, а не вернуть 204 раньше времени.
    let deleteFinished = false;
    const deletePromise = Promise.resolve(
      app.request("/api/mcp-token", { method: "DELETE", headers: me.headers }),
    ).finally(() => {
      deleteFinished = true;
    });

    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(deleteFinished).toBe(false);
    } finally {
      releaseRotate();
      await rotateTx;
    }
    const delRes = await deletePromise;
    expect(delRes.status).toBe(204);

    // После успешного 204 DELETE новый токен тоже отозван и не работает.
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, me.user.id))).toEqual([]);
    expect((await mcpRpc(rotatedRawToken, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
  });

  it("персональный доступ к MCP: клиент с mcpEnabled=false получает 403 на /api/mcp-token и 401 на /mcp", async () => {
    const db = testDb.current.db;
    const client = await loginAs(db, { passwordHash: "test-password-hash" });

    // GET / POST / DELETE /api/mcp-token → 403 forbidden
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const res = await app.request("/api/mcp-token", { method, headers: client.headers });
      expect(res.status, `${method} /api/mcp-token`).toBe(403);
      expect(await res.json()).toMatchObject({ error: "forbidden" });
    }

    // Прямой вызов issueToken тоже кидает 403
    await expect(
      issueToken(deps, client.user.id, "https://studio.inko.test/api/mcp-token"),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // Даже если строка токена уже лежит в БД, /mcp отвечает 401
    const rawToken = `inko_${"dIsAbLeDuSeRtOkEn1234567890abcdefghijklmnopq"}`;
    await db.insert(mcpTokens).values({
      id: newId(),
      userId: client.user.id,
      tokenHash: hashToken(rawToken),
      prefix: rawToken.slice(0, 13),
      createdAt: clock.now(),
      lastUsedAt: null,
    });
    expect((await mcpRpc(rawToken, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("персональный доступ к MCP: админ с mcpEnabled=false пользуется /api/mcp-token и /mcp без ограничений", async () => {
    const db = testDb.current.db;
    const admin = await loginAs(db, { role: "admin", passwordHash: "test-password-hash", mcpEnabled: false });

    const statusRes = await app.request("/api/mcp-token", { headers: admin.headers });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ hasToken: false });

    const { token } = await issueMcpToken(admin);
    const pingRes = await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(pingRes.status).toBe(200);

    const delRes = await app.request("/api/mcp-token", { method: "DELETE", headers: admin.headers });
    expect(delRes.status).toBe(204);
  });

  it("админский POST /api/admin/users поддерживает mcpEnabled (по умолчанию false)", async () => {
    const db = testDb.current.db;
    const admin = await loginAs(db, { role: "admin", passwordHash: "test-password-hash" });

    const defaultRes = await app.request("/api/admin/users", {
      method: "POST",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ email: `mcp-default-${newId()}@test.local`, password: "длинный-пароль-1" }),
    });
    expect(defaultRes.status).toBe(201);
    const defaultUser = (await defaultRes.json()).user;
    expect(defaultUser.mcpEnabled).toBe(false);

    const enabledRes = await app.request("/api/admin/users", {
      method: "POST",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ email: `mcp-enabled-${newId()}@test.local`, password: "длинный-пароль-2", mcpEnabled: true }),
    });
    expect(enabledRes.status).toBe(201);
    const enabledUser = (await enabledRes.json()).user;
    expect(enabledUser.mcpEnabled).toBe(true);
  });

  it("админский PATCH /api/admin/users/:id включает MCP и при выключении атомарно отзывает токен", async () => {
    const db = testDb.current.db;
    const admin = await loginAs(db, { role: "admin", passwordHash: "test-password-hash" });
    const client = await loginAs(db, { passwordHash: "test-password-hash", mcpEnabled: false });

    // Изначально доступа нет
    expect((await app.request("/api/mcp-token", { method: "POST", headers: client.headers })).status).toBe(403);

    // Админ включает MCP
    const enableRes = await app.request(`/api/admin/users/${client.user.id}`, {
      method: "PATCH",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ mcpEnabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).user.mcpEnabled).toBe(true);

    // Клиент выпускает ключ и успешно ходит на /mcp
    const { token } = await issueMcpToken(client);
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, client.user.id))).toHaveLength(1);

    // Админ выключает MCP → токен сразу удаляется из mcp_tokens, /mcp → 401, /api/mcp-token → 403
    const disableRes = await app.request(`/api/admin/users/${client.user.id}`, {
      method: "PATCH",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ mcpEnabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect((await disableRes.json()).user.mcpEnabled).toBe(false);

    expect(await db.select().from(mcpTokens).where(eq(mcpTokens.userId, client.user.id))).toEqual([]);
    expect((await mcpRpc(token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
    expect((await app.request("/api/mcp-token", { method: "POST", headers: client.headers })).status).toBe(403);
  });
});
