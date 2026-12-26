import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ELEVENLABS_MCP_CLIENT_ID } from "@server/config";
import { keySets } from "@server/db/schema";
import { createTestApp, testConfig } from "../helpers/app";
import { startFakeAntidebotServer } from "../helpers/fake-antidebot";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

type ProxyIntercept = (req: { method: string; path: string }) => Promise<void> | void;

async function startAntidebotProxy(upstreamBaseUrl: string) {
  let onBeforeRequest: ProxyIntercept | undefined;
  const upstream = new URL(upstreamBaseUrl);
  const events: string[] = [];

  const server: Server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

    events.push(`start:${method} ${path}`);
    if (onBeforeRequest) await onBeforeRequest({ method, path });

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") headers[k] = v;
    }
    const upstreamRes = await fetch(`${upstream.origin}${path}`, {
      method,
      headers,
      body: method === "GET" || method === "DELETE" ? undefined : body,
    });
    const resBuf = Buffer.from(await upstreamRes.arrayBuffer());
    events.push(`done:${method} ${path}`);
    res.writeHead(upstreamRes.status, {
      "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
    });
    res.end(resBuf);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    events,
    setOnBeforeRequest(fn: ProxyIntercept | undefined) {
      onBeforeRequest = fn;
    },
  };
}

async function setupRaceEnv() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date("2026-12-20T12:00:00Z"));
  const fake = await startFakeAntidebotServer();
  cleanups.push(() => fake.close());
  const proxy = await startAntidebotProxy(fake.baseUrl);

  const config = testConfig({
    imageProvider: "fake",
    antidebot: {
      baseUrl: proxy.baseUrl,
      apiToken: fake.masterToken,
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      oauthClientId: DEFAULT_ELEVENLABS_MCP_CLIENT_ID,
    },
  });
  const { app, deps } = createTestApp(db, { config, clock });
  const admin = await loginAs(db, { role: "admin" });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...admin.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  return { db, clock, fake, proxy, app, deps, admin, send };
}

describe("Гонки админских маршрутов MCP-наборов", () => {
  it("disconnect сериализован с connect под inko_mcp_finalize: параллельный connect ждёт завершения внешнего disconnect", async () => {
    const { db, fake, proxy, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Disconnect vs Connect" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.10:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // Тормозим внешний DELETE /mcp/disconnect, чтобы во время него стартовал новый POST /mcp/connect.
    let disconnectEntered!: () => void;
    let releaseDisconnect!: () => void;
    const disconnectEnteredPromise = new Promise<void>((r) => { disconnectEntered = r; });
    const disconnectGate = new Promise<void>((r) => { releaseDisconnect = r; });
    let connectCalledBeforeDisconnectDone = false;
    let disconnectDone = false;

    proxy.setOnBeforeRequest(async ({ method, path }) => {
      if (method === "DELETE" && path.endsWith("/mcp/disconnect")) {
        disconnectEntered();
        await disconnectGate;
        disconnectDone = true;
      } else if (method === "POST" && path.endsWith("/mcp/connect") && !disconnectDone) {
        connectCalledBeforeDisconnectDone = true;
      }
    });

    const discPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/disconnect`, {});
    await disconnectEnteredPromise;

    const connectPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    await new Promise((r) => setTimeout(r, 60));
    expect(connectCalledBeforeDisconnectDone).toBe(false);

    releaseDisconnect();
    const [discRes, connectRes] = await Promise.all([discPromise, connectPromise]);
    expect(discRes.status).toBe(200);
    expect(connectRes.status).toBe(200);
    expect(connectCalledBeforeDisconnectDone).toBe(false);

    // Новый connect победил и не был сбит запоздалым disconnect ни в Antidebot, ни в БД.
    expect(fake.profiles.get(profileId)!.mcpStatus).toBe("pending");
    const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(row!.elevenlabsMcpLastStatus).toBe("pending");
  });

  it("запоздалый запрос смены прокси возвращает 409 и удаляет только свой профиль, не трогая более новый", async () => {
    const { db, fake, proxy, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Profile Race" })).json();
    const { keySet: initial } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.1:8080:u:p", protocol: "http" })
    ).json();
    const initialProfileId = initial.elevenlabsMcpProfileId as string;

    // Первый запрос (slow) задерживается на check-proxy; за это время второй (fast) успевает заменить профиль.
    let slowCheckEntered!: () => void;
    let releaseSlowCheck!: () => void;
    const slowCheckEnteredPromise = new Promise<void>((r) => { slowCheckEntered = r; });
    const slowCheckGate = new Promise<void>((r) => { releaseSlowCheck = r; });
    let slowProfileId: string | null = null;

    proxy.setOnBeforeRequest(async ({ method, path }) => {
      if (method === "POST" && path.endsWith("/check-proxy") && slowProfileId === null) {
        slowProfileId = path.split("/")[3] ?? null;
        slowCheckEntered();
        await slowCheckGate;
      }
    });

    const slowPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, {
      proxy: "203.0.113.2:8080:u:p",
      protocol: "http",
    });
    await slowCheckEnteredPromise;

    const fastRes = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, {
      proxy: "203.0.113.3:8080:u:p",
      protocol: "http",
    });
    expect(fastRes.status).toBe(200);
    const fastProfileId = (await fastRes.json()).keySet.elevenlabsMcpProfileId as string;
    expect(fastProfileId).not.toBe(initialProfileId);

    // Отпускаем запоздалый запрос — он должен получить 409 и удалить только свой slowProfileId.
    releaseSlowCheck();
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe(409);

    const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(row!.elevenlabsMcpProfileId).toBe(fastProfileId);
    expect(fake.profiles.has(fastProfileId)).toBe(true);
    expect(fake.profiles.has(slowProfileId!)).toBe(false);
    expect(fake.profiles.has(initialProfileId)).toBe(false);
  });

  it("finalize вызывает stopProfile до освобождения лока inko_mcp_finalize: старое подтверждение не закрывает браузер нового connect", async () => {
    const { fake, proxy, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Finalize Stop Lock" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.20:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    fake.profiles.get(profileId)!.running = true;

    // Тормозим POST /stop из finalize; параллельный mcp/connect должен дождаться stopProfile и только потом запустить браузер и OAuth.
    let stopEntered!: () => void;
    let releaseStop!: () => void;
    const stopEnteredPromise = new Promise<void>((r) => { stopEntered = r; });
    const stopGate = new Promise<void>((r) => { releaseStop = r; });
    let stopFinished = false;
    let connectStartedBeforeStopFinished = false;

    proxy.setOnBeforeRequest(async ({ method, path }) => {
      if (method === "POST" && path.endsWith("/stop")) {
        stopEntered();
        await stopGate;
        stopFinished = true;
      } else if (method === "POST" && (path.endsWith("/start") || path.endsWith("/mcp/connect")) && !stopFinished) {
        connectStartedBeforeStopFinished = true;
      }
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
    await stopEnteredPromise;

    const reconnectPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    await new Promise((r) => setTimeout(r, 60));
    expect(connectStartedBeforeStopFinished).toBe(false);

    releaseStop();
    const [finRes, recRes] = await Promise.all([finalizePromise, reconnectPromise]);
    expect(finRes.status).toBe(200);
    expect((await finRes.json()).browserStopped).toBe(true);
    expect(recRes.status).toBe(200);
    expect(connectStartedBeforeStopFinished).toBe(false);

    // Новый connect запустил браузер ПОСЛЕ stopProfile, поэтому браузер остался открыт!
    expect(fake.profiles.get(profileId)!.running).toBe(true);
    expect(fake.profiles.get(profileId)!.mcpStatus).toBe("pending");
  });

  it("Audit13 Task5: mcp/finalize без force завершает подключение, если статус стал error и валидного токена ещё нет", async () => {
    const { db, fake, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Finalize From Error" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.30:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    // Браузер подтвердил OAuth в Antidebot, но keepalive успел перевести набор в error без токена
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    await db
      .update(keySets)
      .set({
        elevenlabsMcpLastStatus: "error",
        elevenlabsMcpLastError: "Подтверждение в браузере готово — завершите подключение MCP",
      })
      .where(eq(keySets.id, keySet.id));

    const finRes = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
    expect(finRes.status).toBe(200);
    const finBody = await finRes.json();
    expect(finBody.connectedInApp).toBe(true);
    expect(finBody.keySet.elevenlabsMcpLastStatus).toBe("connected");

    const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(row!.elevenlabsMcpLastStatus).toBe("connected");
    expect(row!.elevenlabsMcpToken).toBeTruthy();
  });

  it("Audit13 Task6: замена прокси возвращает 409 и удаляет только новый профиль, если во время check-proxy на старом профиле начат новый pending connect", async () => {
    const { db, clock, fake, proxy, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Proxy vs Reconnect Pending" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.40:8080:u:p", protocol: "http" })
    ).json();
    const initialProfileId = withProf.elevenlabsMcpProfileId as string;

    // Профиль уже в pending от первой попытки подключения (t = 0)
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);

    // Тормозим check-proxy при замене прокси, чтобы во время неё из другой вкладки запустился новый mcp/connect того же профиля
    let checkEntered!: () => void;
    let releaseCheck!: () => void;
    const checkEnteredPromise = new Promise<void>((r) => { checkEntered = r; });
    const checkGate = new Promise<void>((r) => { releaseCheck = r; });
    let newProfileId: string | null = null;

    proxy.setOnBeforeRequest(async ({ method, path }) => {
      if (method === "POST" && path.endsWith("/check-proxy") && newProfileId === null) {
        newProfileId = path.split("/")[3] ?? null;
        checkEntered();
        await checkGate;
      }
    });

    const replacePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, {
      proxy: "203.0.113.41:8080:u:p",
      protocol: "http",
    });
    await checkEnteredPromise;

    // Сдвигаем часы и запускаем новое подключение на том же initialProfileId
    clock.advance(5_000);
    const secondConnectRes = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    expect(secondConnectRes.status).toBe(200);

    // Отпускаем замену прокси — она должна увидеть обновлённый checkedAt в pending, вернуть 409 и удалить только newProfileId
    releaseCheck();
    const replaceRes = await replacePromise;
    expect(replaceRes.status).toBe(409);

    const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(row!.elevenlabsMcpProfileId).toBe(initialProfileId);
    expect(row!.elevenlabsMcpLastStatus).toBe("pending");
    expect(fake.profiles.has(initialProfileId)).toBe(true);
    expect(fake.profiles.has(newProfileId!)).toBe(false);
  });

  it("Audit14B: POST /api/admin/key-sets/:id/check не перезаписывает статус в БД на pending при status=pending от Antidebot", async () => {
    const { db, fake, send } = await setupRaceEnv();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Check Pending Guard" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.50:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // Рассинхрон на стороне Antidebot: шлюз возвращает status="pending", хотя в БД набор connected
    fake.profiles.get(profileId)!.mcpStatus = "pending";
    fake.profiles.get(profileId)!.lastError = "waiting oauth";

    const checkRes = await send("POST", `/api/admin/key-sets/${keySet.id}/check`);
    expect(checkRes.status).toBe(200);
    const checkBody = await checkRes.json();
    expect(checkBody.ok).toBe(false);
    expect(checkBody.problems[0]?.message).toMatch(/pending/i);

    // Статус и ошибка в БД не должны перезаписаться на pending / waiting oauth
    const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(row!.elevenlabsMcpLastStatus).toBe("connected");
    expect(row!.elevenlabsMcpLastError).toBeNull();
  });
});
