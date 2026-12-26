import { readFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { creditOperations, generations, keySets, mcpPacingSlots, providerTasks, results, users } from "@server/db/schema";
import { createDbMcpCoordinator } from "@server/providers/elevenlabs-mcp/db-coordinator";
import { createGenerationJobs, SUBMIT_SETTLE_MS } from "@server/generation/jobs";
import { providerCatalog } from "@server/generation/provider-catalog";
import { createKeySetRegistry } from "@server/key-sets/registry";
import { cipherOf, sealMcpToken } from "@server/key-sets/repo";
import { loadServiceSettings } from "@server/service-settings/index";
import { priceOf } from "@shared/pricing";
import { referenceSchema } from "@shared/api/references";
import { planVideo } from "@shared/video-plan";
import { videoPricing } from "@shared/video-models";
import { createTestApp, testConfig } from "../helpers/app";
import { startFakeAntidebotServer } from "../helpers/fake-antidebot";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Интеграционный тест Этапа 2: полный цикл генерации картинок и видео через MCP-набор ключей
// и локальный поддельный Antidebot MCP-шлюз.
// - Скачивание готовых картинок и видео идёт строго через POST <mcpUrl>/fetch-media (никаких прямых fetch на GCS/EL).
// - Два пользователя на одном MCP-наборе идут строго последовательно с паузой, без наложения.
// - Списание кредитов идёт во внутренней валюте студии.

const testDb = useTestDatabase();
const cleanups: Array<() => Promise<void>> = [];

const SAMPLE_IMAGE_BYTES = readFileSync(new URL("../fixtures/images/apple.webp", import.meta.url));
const SAMPLE_LARGE_IMAGE_BYTES = readFileSync(new URL("../fixtures/images/astronaut.webp", import.meta.url));
const SAMPLE_VIDEO_BYTES = readFileSync(new URL("../fixtures/video/tiny.mp4", import.meta.url));

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  await testDb.current.db
    .update(generations)
    .set({ status: "failed", lateWatchUntil: null })
    .where(inArray(generations.status, ["queued", "submitting", "running", "failed", "partial"]));
});

const MCP_TOOLS = [
  {
    name: "creative_generate_image",
    inputSchema: {
      type: "object",
      properties: {
        model_id: { type: "string" },
        prompt: { type: "string" },
        aspect_ratio: { type: "string" },
        resolution: { type: "string" },
        quality: { type: "string" },
        background: { type: "string" },
        images: { type: "array" },
      },
      required: ["model_id", "prompt"],
    },
  },
  {
    name: "creative_generate_video",
    inputSchema: {
      type: "object",
      properties: {
        model_id: { type: "string" },
        prompt: { type: "string" },
        aspect_ratio: { type: "string" },
        resolution: { type: "string" },
        duration_secs: { type: "number" },
        generate_audio: { type: "boolean" },
        start_frame: { type: "object" },
        end_frame: { type: "object" },
        images: { type: "array" },
      },
      required: ["model_id", "prompt"],
    },
  },
  {
    name: "creative_get_flow_run_status",
    inputSchema: {
      type: "object",
      properties: {
        flow_run_id: { type: "string" },
      },
      required: ["flow_run_id"],
    },
  },
];

async function setupMcpStudio(options: { submitGapMinMs?: number; submitGapMaxMs?: number; runDelayMs?: number } = {}) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
  const timers = createManualTimers(clock);

  const runs = new Map<string, { kind: "image" | "video"; status: "pending" | "completed"; url: string; mime: string; credits: number; polls: number }>();
  const fetchMediaCalls: Array<{ url: string; useOauth: unknown }> = [];
  let inFlightToolCalls = 0;
  let maxInFlightToolCalls = 0;
  const submitIntervals: Array<{ id: string; startedAt: number; endedAt: number }> = [];
  let runSeq = 0;
  const runPrefix = crypto.randomUUID().slice(0, 8);

  const fake = await startFakeAntidebotServer({
    mcpHandler: async (_profile, body, ctx) => {
      const rpc = (body ?? {}) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (rpc.method === "initialize") {
        return {
          httpStatus: 200,
          headers: { "mcp-session-id": "fake-mcp-session-1" },
          body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "fake-el-mcp" } } },
        };
      }
      if (rpc.method === "notifications/initialized") {
        return { httpStatus: 202, body: null };
      }
      if (rpc.method === "tools/list") {
        expect(ctx?.sessionId).toBe("fake-mcp-session-1");
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } };
      }
      if (rpc.method === "tools/call") {
        inFlightToolCalls++;
        if (inFlightToolCalls > maxInFlightToolCalls) maxInFlightToolCalls = inFlightToolCalls;
        const startedAt = Date.now();
        try {
          if (options.runDelayMs) await new Promise((resolve) => setTimeout(resolve, options.runDelayMs));
          const params = rpc.params ?? {};
          const name = String(params.name ?? "");
          const args = (params.arguments ?? {}) as Record<string, unknown>;

          if (name === "creative_generate_image") {
            const id = `mcp_img_${runPrefix}_${++runSeq}`;
            runs.set(id, {
              kind: "image",
              status: "pending",
              url: `https://storage.googleapis.com/fake-el-results/${id}.webp`,
              mime: "image/webp",
              credits: 54,
              polls: 0,
            });
            submitIntervals.push({ id, startedAt, endedAt: Date.now() });
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: id, status: "pending" }) }] },
              },
            };
          }

          if (name === "creative_generate_video") {
            const id = `mcp_vid_${runPrefix}_${++runSeq}`;
            runs.set(id, {
              kind: "video",
              status: "pending",
              url: `https://storage.googleapis.com/fake-el-results/${id}.mp4`,
              mime: "video/mp4",
              credits: 2424,
              polls: 0,
            });
            submitIntervals.push({ id, startedAt, endedAt: Date.now() });
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: id, status: "pending" }) }] },
              },
            };
          }

          if (name === "creative_get_flow_run_status") {
            const id = String(args.flow_run_id ?? "");
            const run = runs.get(id);
            if (!run) {
              return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "not found" }] } } };
            }
            run.polls++;
            if (run.polls >= 1) run.status = "completed";
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        flow_run_id: id,
                        status: run.status,
                        content_url: run.url,
                        content_mime_type: run.mime,
                        credits_used: run.credits,
                      }),
                    },
                  ],
                },
              },
            };
          }

          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `Unknown tool ${name}` } } };
        } finally {
          inFlightToolCalls--;
        }
      }
      return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
    },
    fetchMediaHandler: (_profile, body) => {
      const payload = (body ?? {}) as { url?: string; use_oauth?: unknown };
      fetchMediaCalls.push({ url: String(payload.url ?? ""), useOauth: payload.use_oauth });
      if (String(payload.url).endsWith(".mp4")) {
        return { httpStatus: 200, contentType: "video/mp4", body: SAMPLE_VIDEO_BYTES };
      }
      return { httpStatus: 200, contentType: "image/webp", body: SAMPLE_IMAGE_BYTES };
    },
  });
  cleanups.push(() => fake.close());

  // Создаём профиль и подключённый MCP-набор ключей в базе
  const profileId = "prof_mcp_stage2";
  const gatewayToken = "adb_mcp_stage2_secret_tok_001";
  fake.profiles.set(profileId, {
    id: profileId,
    name: "MCP Stage 2",
    proxy: "http://user:pass@203.0.113.55:8080",
    platform_os: "linux",
    keep_open: false,
    running: false,
    openedUrls: [],
    proxyStatus: "ok",
    proxyExitIp: "203.0.113.55",
    proxyCountry: "DE",
    mcpStatus: "connected",
    mcpUrl: "https://api.elevenlabs.io/v1/mcp",
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    hasRefreshToken: true,
    gatewayToken,
    lastError: null,
    pendingExpiresAt: null,
  });

  const config = testConfig({
    imageProvider: "elevenlabs",
    antidebot: {
      baseUrl: fake.baseUrl,
      apiToken: fake.masterToken,
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
    },
  });
  const cipher = cipherOf(config);
  const keySetId = crypto.randomUUID();
  await db.insert(keySets).values({
    id: keySetId,
    name: "MCP Набор",
    enabled: true,
    elevenlabsMode: "mcp",
    elevenlabsMcpProfileId: profileId,
    elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
    elevenlabsMcpToken: sealMcpToken(cipher, keySetId, gatewayToken),
    elevenlabsMcpMaxUsers: 2,
    elevenlabsMcpLastStatus: "connected",
  });

  const keySetsRegistry = createKeySetRegistry({
    config,
    db,
    mcpOptions: {
      submitGapMinMs: options.submitGapMinMs ?? 0,
      submitGapMaxMs: options.submitGapMaxMs ?? 0,
      pollGapMinMs: 0,
      pollGapMaxMs: 0,
      minPollIntervalMs: 0,
      minVideoPollIntervalMs: 0,
    },
  });

  const { app, deps } = createTestApp(db, { config, clock, keySets: keySetsRegistry });
  const jobs = createGenerationJobs({ ...deps, timers });
  cleanups.push(() => jobs.stop());

  const access = (await keySetsRegistry.access(keySetId))!;
  const catalog = providerCatalog(access);

  return {
    db,
    clock,
    timers,
    fake,
    config,
    app,
    deps,
    jobs,
    keySetId,
    keySetsRegistry,
    access,
    catalog,
    fetchMediaCalls,
    submitIntervals,
    getMaxInFlight: () => maxInFlightToolCalls,
    settings: await loadServiceSettings(db),
  };
}

describe("ElevenLabs MCP: полный цикл генерации через keySets и /fetch-media", () => {
  it("открывает все модели ElevenLabs (включая veo-3.1* и seedance-*), и закрывает доступ если MCP не подключён", async () => {
    const { db, config, access, catalog, keySetsRegistry } = await setupMcpStudio();

    expect(access.elevenlabs).toBeDefined();
    expect(access.elevenlabs).toBeDefined();
    const imageIds = catalog.models.map((m) => m.id);
    const videoIds = catalog.video.map((m) => m.id);
    expect(imageIds).toEqual(
      expect.arrayContaining([
        "gpt-image-2.5-flare",
        "seedream-5.0-pro",
        "seedream-5.5",
        "nano-banana-3",
        "nano-banana-2.1",
        "ideogram-4.6",
      ]),
    );
    expect(videoIds).toEqual(expect.arrayContaining(["veo-3.1", "veo-3.1-fast", "seedance-2.5", "seedance-2.0", "seedance-2.0-fast", "seedance-2.0-mini"]));

    // Неподключённый MCP-набор (без url/token) доступ к ElevenLabs НЕ открывает
    const disconnectedId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: disconnectedId,
      name: "MCP без подключения",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpUrl: null,
      elevenlabsMcpToken: null,
    });
    const disconnectedAccess = await keySetsRegistry.access(disconnectedId);
    expect(disconnectedAccess?.elevenlabs).toBeUndefined();
    expect(config.imageProvider).toBe("elevenlabs");
  });

  it("генерирует картинку и видео, скачивает строго через /fetch-media и списывает кредиты во внутренней валюте студии", async () => {
    const env = await setupMcpStudio();
    const startBalance = 10_000;
    const user = await loginAs(env.db, { keySetId: env.keySetId, balance: startBalance });

    // 1. Запуск картинки (GPT Image 2.5 Flare low 1K 1:1)
    const imgPrice = priceOf(
      { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      env.catalog.priceTable,
    );
    const imgRes = await env.app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "красное яблоко",
        modelId: "gpt-image-2.5-flare",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [],
        expectedPrice: imgPrice,
      }),
    );
    expect(imgRes.status).toBe(201);
    const imgGenId = (await imgRes.json()).generation.id as string;

    // 2. Запуск видео (Veo 3.1 Fast, 720p, 16:9, 4 с, без звука)
    const veoModel = env.catalog.video.find((m) => m.id === "veo-3.1-fast")!;
    const vidPlan = planVideo(veoModel, { frames: {}, references: [], duration: 4, resolution: "720p", aspect: "16:9", sound: false, count: 1 }, videoPricing(1));
    const vidPrice = vidPlan.price.total;
    const vidRes = await env.app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        kind: "video",
        clientId: crypto.randomUUID(),
        prompt: "волны у берега",
        modelId: "veo-3.1-fast",
        duration: 4,
        resolution: "720p",
        aspect: "16:9",
        sound: false,
        count: 1,
        referenceIds: [],
        expectedPrice: vidPrice,
      }),
    );
    expect(vidRes.status).toBe(201);
    const vidGenId = (await vidRes.json()).generation.id as string;

    // Прогоняем фоновую работу (submit → poll → accept через /fetch-media)
    env.jobs.kick();
    await env.jobs.idle();
    for (let i = 0; i < 15; i++) {
      const [g1] = await env.db.select().from(generations).where(eq(generations.id, imgGenId));
      const [g2] = await env.db.select().from(generations).where(eq(generations.id, vidGenId));
      if (g1?.status === "completed" && g2?.status === "completed") break;
      env.timers.fireNext();
      await env.jobs.idle();
    }

    const [imgGen] = await env.db.select().from(generations).where(eq(generations.id, imgGenId));
    const [vidGen] = await env.db.select().from(generations).where(eq(generations.id, vidGenId));
    expect(imgGen?.status).toBe("completed");
    expect(imgGen?.provider).toBe("elevenlabs");
    expect(vidGen?.status).toBe("completed");
    expect(vidGen?.provider).toBe("elevenlabs");

    // Результаты готовы на диске и в БД
    const imgResults = await env.db.select().from(results).where(eq(results.generationId, imgGenId));
    const vidResults = await env.db.select().from(results).where(eq(results.generationId, vidGenId));
    expect(imgResults[0]?.status).toBe("ready");
    expect(imgResults[0]?.originalKey).toBeTruthy();
    expect(vidResults[0]?.status).toBe("ready");
    expect(vidResults[0]?.originalKey).toBeTruthy();
    expect(vidResults[0]?.durationMs).toBeGreaterThan(0);

    // Скачивание ОБОИХ файлов прошло строго через POST <mcpUrl>/fetch-media с use_oauth: false
    expect(env.fetchMediaCalls).toHaveLength(2);
    expect(env.fetchMediaCalls.map((c) => c.url)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^https:\/\/storage\.googleapis\.com\/fake-el-results\/mcp_img_[a-f0-9]+_\d+\.webp$/),
        expect.stringMatching(/^https:\/\/storage\.googleapis\.com\/fake-el-results\/mcp_vid_[a-f0-9]+_\d+\.mp4$/),
      ]),
    );
    for (const call of env.fetchMediaCalls) {
      expect(call.useOauth).toBe(false);
    }

    // Списание кредитов во внутренней валюте студии (1 кредит = 1 цент; charge в credit_operations хранится со знаком «минус»)
    const [userRow] = await env.db.select({ balance: users.balance }).from(users).where(eq(users.id, user.user.id));
    expect(userRow!.balance).toBe(startBalance - imgPrice - vidPrice);
    const charges = await env.db.select().from(creditOperations).where(eq(creditOperations.userId, user.user.id));
    expect(charges.filter((c) => c.kind === "charge").reduce((acc, c) => acc + c.amount, 0)).toBe(-(imgPrice + vidPrice));
  });

  it("два пользователя на одном MCP-наборе идут строго последовательно с паузой, без наложения", async () => {
    const env = await setupMcpStudio({ submitGapMinMs: 80, submitGapMaxMs: 90, runDelayMs: 30 });
    const user1 = await loginAs(env.db, { keySetId: env.keySetId, balance: 5_000 });
    const user2 = await loginAs(env.db, { keySetId: env.keySetId, balance: 5_000 });

    const imgPrice = priceOf(
      { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      env.catalog.priceTable,
    );

    const [r1, r2] = await Promise.all([
      env.app.request(
        "/api/generations",
        jsonRequest(user1.headers, {
          clientId: crypto.randomUUID(),
          prompt: "пользователь один",
          modelId: "gpt-image-2.5-flare",
          quality: "low",
          resolution: "1K",
          aspect: "1:1",
          count: 1,
          referenceIds: [],
          expectedPrice: imgPrice,
        }),
      ),
      env.app.request(
        "/api/generations",
        jsonRequest(user2.headers, {
          clientId: crypto.randomUUID(),
          prompt: "пользователь два",
          modelId: "gpt-image-2.5-flare",
          quality: "low",
          resolution: "1K",
          aspect: "1:1",
          count: 1,
          referenceIds: [],
          expectedPrice: imgPrice,
        }),
      ),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const g1Id = (await r1.json()).generation.id as string;
    const g2Id = (await r2.json()).generation.id as string;

    env.jobs.kick();
    await env.jobs.idle();
    for (let i = 0; i < 15; i++) {
      const [g1] = await env.db.select().from(generations).where(eq(generations.id, g1Id));
      const [g2] = await env.db.select().from(generations).where(eq(generations.id, g2Id));
      if (g1?.status === "completed" && g2?.status === "completed") break;
      env.timers.fireNext();
      await env.jobs.idle();
    }

    // Строго 1 вызов одновременно, без наложения, с паузой >= 70 мс между первым и вторым submit
    expect(env.getMaxInFlight()).toBe(1);
    expect(env.submitIntervals).toHaveLength(2);
    const [first, second] = env.submitIntervals;
    expect(second!.startedAt).toBeGreaterThanOrEqual(first!.endedAt + 70);
  });

  it("синхронный готовый результат MCP (mcp-sync:*) сохраняется сразу при submit без poll и переживает перезапуск", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
    const timers = createManualTimers(clock);
    let statusCalls = 0;

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number | string; method?: string; params?: { name?: string } };
        if (rpc.method === "initialize") {
          return {
            httpStatus: 200,
            headers: { "mcp-session-id": "sess-sync" },
            body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } },
          };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
          // Готовая картинка прямо в ответе submit без flow_run_id (синтетический mcp-sync:*)
          return {
            httpStatus: 200,
            body: {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "image", data: SAMPLE_IMAGE_BYTES.toString("base64"), mimeType: "image/webp" }],
              },
            },
          };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
          statusCalls++;
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "not found" }] } } };
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_mcp_sync";
    const gatewayToken = "adb_mcp_sync_tok_001";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP Sync",
      proxy: "http://user:pass@203.0.113.56:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.56",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({ imageProvider: "elevenlabs", antidebot: { baseUrl: fake.baseUrl, apiToken: fake.masterToken, mcpUrl: "https://api.elevenlabs.io/v1/mcp", oauthClientId: "https://vscode.dev/oauth/client-metadata.json" } });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Sync Набор",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    const keySetsRegistry = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0 },
    });
    const { app, deps } = createTestApp(db, { config, clock, keySets: keySetsRegistry });
    const jobs = createGenerationJobs({ ...deps, timers });
    cleanups.push(() => jobs.stop());

    const user = await loginAs(db, { keySetId, balance: 5_000 });
    const catalog = providerCatalog((await keySetsRegistry.access(keySetId))!);
    const imgPrice = priceOf(
      { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      catalog.priceTable,
    );
    const res = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "синхронный кот",
        modelId: "gpt-image-2.5-flare",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [],
        expectedPrice: imgPrice,
      }),
    );
    expect(res.status).toBe(201);
    const genId = (await res.json()).generation.id as string;

    // Один kick без единого тика таймеров опроса (poll не вызывается) — результат уже сохранён в БД и на диске!
    jobs.kick();
    await jobs.idle();

    expect(statusCalls).toBe(0);
    const [gen] = await db.select().from(generations).where(eq(generations.id, genId));
    expect(gen?.status).toBe("completed");
    const [variant] = await db.select().from(results).where(eq(results.generationId, genId));
    expect(variant?.status).toBe("ready");
    expect(variant?.originalKey).toBeTruthy();

    // Имитируем жёсткий перезапуск (новый реестр без RAM-кэша): работа остаётся completed и не ломается!
    const freshRegistry = createKeySetRegistry({ config, db });
    const freshJobs = createGenerationJobs({ ...createTestApp(db, { config, clock, keySets: freshRegistry }).deps, timers: createManualTimers(clock) });
    cleanups.push(() => freshJobs.stop());
    await freshJobs.start();
    await freshJobs.idle();

    expect(statusCalls).toBe(0);
    const [afterRestart] = await db.select().from(generations).where(eq(generations.id, genId));
    expect(afterRestart?.status).toBe("completed");
  });

  it("очередь MCP: просроченный вариант в очереди отменяется до платного вызова, а активный продлевает submittedAt против SUBMIT_SETTLE_MS", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
    const timers = createManualTimers(clock);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const calledPrompts: string[] = [];

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number | string; method?: string; params?: { name?: string; arguments?: { prompt?: string } } };
        if (rpc.method === "initialize") {
          return { httpStatus: 200, headers: { "mcp-session-id": "sess-q" }, body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } } };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
          const prompt = String(rpc.params.arguments?.prompt ?? "");
          calledPrompts.push(prompt);
          if (prompt === "первый слот") await firstGate;
          return {
            httpStatus: 200,
            body: {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: `run_q_${crypto.randomUUID().slice(0, 8)}`, status: "pending" }) }] },
            },
          };
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_mcp_queue";
    const gatewayToken = "adb_mcp_queue_tok_001";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP Queue",
      proxy: "http://user:pass@203.0.113.57:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.57",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({
      imageProvider: "elevenlabs",
      generationTimeoutMs: 5 * 60_000,
      antidebot: { baseUrl: fake.baseUrl, apiToken: fake.masterToken, mcpUrl: "https://api.elevenlabs.io/v1/mcp", oauthClientId: "https://vscode.dev/oauth/client-metadata.json" },
    });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Queue Набор",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    const registry = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0 },
    });
    const { app, deps } = createTestApp(db, { config, clock, keySets: registry });
    const jobs = createGenerationJobs({ ...deps, timers });
    cleanups.push(() => jobs.stop());

    const user = await loginAs(db, { keySetId, balance: 10_000 });
    const catalog = providerCatalog((await registry.access(keySetId))!);
    const imgPrice = priceOf(
      { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      catalog.priceTable,
    );

    // 1. Первая генерация (держит слот MCP)
    const r1 = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "первый слот",
        modelId: "gpt-image-2.5-flare",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [],
        expectedPrice: imgPrice,
      }),
    );
    const id1 = (await r1.json()).generation.id as string;
    jobs.kick();
    // Ждём, пока первый запрос точно занял слот MCP и остановился на firstGate.
    await expect.poll(() => calledPrompts).toEqual(["первый слот"]);

    // 2. Вторая генерация: истечёт по дедлайну, пока ждёт в очереди
    const r2 = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "просроченный слот",
        modelId: "gpt-image-2.5-flare",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [],
        expectedPrice: imgPrice,
      }),
    );
    // 3. Третья генерация: активная, дождётся слота и должна обновить submittedAt > initial
    const r3 = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "живой слот",
        modelId: "gpt-image-2.5-flare",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [],
        expectedPrice: imgPrice,
      }),
    );
    const id2 = (await r2.json()).generation.id as string;
    const id3 = (await r3.json()).generation.id as string;

    // Укорачиваем дедлайн второй генерации до 10 с
    await db.update(generations).set({ deadlineAt: new Date(clock.ms() + 10_000) }).where(eq(generations.id, id2));

    jobs.kick();
    // Ждём, пока 2-я и 3-я вошли в submitting и ждут pacingQueue за первой
    await expect.poll(async () => (await db.select().from(providerTasks).where(eq(providerTasks.generationId, id2)))[0]?.status).toBe("submitting");
    await expect.poll(async () => (await db.select().from(providerTasks).where(eq(providerTasks.generationId, id3)))[0]?.status).toBe("submitting");
    const initialSubmittedAt3 = (await db.select().from(providerTasks).where(eq(providerTasks.generationId, id3)))[0]!.submittedAt!.getTime();

    // Проходит больше SUBMIT_SETTLE_MS (80с): 2-я просрочена, 3-я ещё в пределах своего 5-минутного дедлайна!
    clock.advance(SUBMIT_SETTLE_MS + 5_000);
    releaseFirst();
    await jobs.idle();

    // 2-я генерация НЕ ушла в платный вызов MCP и закрылась по timeout с возвратом!
    expect(calledPrompts).toEqual(["первый слот", "живой слот"]);
    const [g2] = await db.select().from(generations).where(eq(generations.id, id2));
    expect(g2?.status).toBe("failed");
    expect(g2?.errorCode).toBe("timeout");

    // 3-я генерация обновила submittedAt перед платным вызовом и успешно ушла в running!
    const [task3] = await db.select().from(providerTasks).where(eq(providerTasks.generationId, id3));
    expect(task3?.status).toBe("running");
    expect(task3!.submittedAt!.getTime()).toBeGreaterThan(initialSubmittedAt3);
    expect(id1).toBeTruthy();
  });

  it("две копии сервера (blue/green) сериализуют MCP-запуски одного набора через БД без параллельных вызовов", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
    let inFlight = 0;
    let maxInFlight = 0;
    const intervals: Array<{ startedAt: number; endedAt: number }> = [];
    let seq = 0;

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number | string; method?: string; params?: { name?: string } };
        if (rpc.method === "initialize") {
          return { httpStatus: 200, headers: { "mcp-session-id": `sess-bg-${++seq}` }, body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } } };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          const startedAt = Date.now();
          try {
            await new Promise((resolve) => setTimeout(resolve, 60));
            const endedAt = Date.now();
            intervals.push({ startedAt, endedAt });
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: `bg_run_${intervals.length}`, status: "pending" }) }] },
              },
            };
          } finally {
            inFlight--;
          }
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_mcp_bg";
    const gatewayToken = "adb_mcp_bg_tok_001";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP BlueGreen",
      proxy: "http://user:pass@203.0.113.58:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.58",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({ imageProvider: "elevenlabs", antidebot: { baseUrl: fake.baseUrl, apiToken: fake.masterToken, mcpUrl: "https://api.elevenlabs.io/v1/mcp", oauthClientId: "https://vscode.dev/oauth/client-metadata.json" } });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP BlueGreen Набор",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    // Две полностью независимые копии сервера (у каждой свой createKeySetRegistry и свой PacingQueue!)
    const regA = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 80, submitGapMaxMs: 90, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0 },
    });
    const regB = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 80, submitGapMaxMs: 90, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0 },
    });
    await regA.load([keySetId]);
    await regB.load([keySetId]);
    const adapterA = regA.adapter("elevenlabs", keySetId)!;
    const adapterB = regB.adapter("elevenlabs", keySetId)!;

    const makeTask = (taskId: string) => ({
      taskId,
      modelId: "gpt-image-2.5-flare",
      prompt: "blue green",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    });

    // Обе копии отправляют старт в один и тот же MCP-набор одновременно
    const [outA, outB] = await Promise.all([adapterA.submit(makeTask("bg:a:1")), adapterB.submit(makeTask("bg:b:1"))]);
    expect(outA.kind).toBe("accepted");
    expect(outB.kind).toBe("accepted");

    // Строго 1 вызов одновременно на уровне БД и пауза между запусками >= 70 мс!
    expect(maxInFlight).toBe(1);
    expect(intervals).toHaveLength(2);
    expect(intervals[1]!.startedAt).toBeGreaterThanOrEqual(intervals[0]!.endedAt + 70);
    expect(clock.ms()).toBeGreaterThan(0);
  });

  it("живая схема ElevenLabs MCP (model_parameters, flow_id/session_ids, creative_get_generations, full_res_url) проходит полный цикл для seedream-5.5", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T10:00:00Z"));
    const timers = createManualTimers(clock);
    const seenToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fetchMediaCalls: Array<{ url: string; useOauth: unknown }> = [];
    let statusCalls = 0;

    const LIVE_TOOLS = [
      {
        name: "creative_generate_image",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            model_id: { type: "string" },
            model_parameters: { type: "object" },
            generations_count: { type: "integer" },
            connect_from: { type: "array" },
            flow_id: { type: "string" },
            estimate_only: { type: "boolean" },
          },
          required: ["prompt", "model_id"],
        },
      },
      {
        name: "creative_get_flow_run_status",
        inputSchema: {
          type: "object",
          properties: {
            flow_id: { type: "string" },
            session_ids: { type: "array", items: { type: "string" } },
          },
          required: ["flow_id", "session_ids"],
        },
      },
      {
        name: "creative_get_generations",
        inputSchema: {
          type: "object",
          properties: {
            flow_id: { type: "string" },
            generation_ids: { type: "array", items: { type: "string" } },
          },
          required: ["flow_id", "generation_ids"],
        },
      },
    ];

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (rpc.method === "initialize") {
          return {
            httpStatus: 200,
            headers: { "mcp-session-id": "sess-live-schema" },
            body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } },
          };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_TOOLS } } };
        }
        if (rpc.method === "tools/call") {
          const name = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          seenToolCalls.push({ name, args });

          if (name === "creative_generate_image") {
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        flow_id: "fl_s55_1",
                        node_id: "node_s55_1",
                        session_ids: ["sess_s55_1"],
                        url: "https://elevenlabs.io/app/flows/fl_s55_1",
                      }),
                    },
                  ],
                },
              },
            };
          }
          if (name === "creative_get_flow_run_status") {
            statusCalls += 1;
            const payload =
              statusCalls === 1
                ? { flow_id: "fl_s55_1", sessions: [{ session_id: "sess_s55_1", status: "running" }] }
                : {
                    flow_id: "fl_s55_1",
                    url: "https://elevenlabs.io/app/flows/fl_s55_1",
                    sessions: [{ session_id: "sess_s55_1", status: "completed", generation_ids: ["gen_s55_42"] }],
                  };
            return {
              httpStatus: 200,
              body: { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } },
            };
          }
          if (name === "creative_get_generations") {
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        generations: [
                          {
                            generation_id: "gen_s55_42",
                            status: "completed",
                            full_res_url: "https://storage.googleapis.com/fake-el-results/s55_42.webp",
                            mime_type: "image/webp",
                            credits_used: 122,
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            };
          }
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
      fetchMediaHandler: (_profile, body) => {
        const payload = (body ?? {}) as { url?: string; use_oauth?: unknown };
        fetchMediaCalls.push({ url: String(payload.url ?? ""), useOauth: payload.use_oauth });
        return { httpStatus: 200, contentType: "image/webp", body: SAMPLE_IMAGE_BYTES };
      },
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_mcp_live_schema";
    const gatewayToken = "adb_mcp_live_schema_tok";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP Live Schema",
      proxy: "http://user:pass@203.0.113.57:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.57",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({
      imageProvider: "elevenlabs",
      antidebot: {
        baseUrl: fake.baseUrl,
        apiToken: fake.masterToken,
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Live Schema Набор",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    const keySetsRegistry = createKeySetRegistry({
      config,
      db,
      mcpOptions: {
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        pollGapMinMs: 0,
        pollGapMaxMs: 0,
        minPollIntervalMs: 0,
      },
    });

    const { app, deps } = createTestApp(db, { config, clock, keySets: keySetsRegistry });
    const jobs = createGenerationJobs({ ...deps, timers });
    cleanups.push(() => jobs.stop());

    const access = (await keySetsRegistry.access(keySetId))!;
    const catalog = providerCatalog(access);
    const user = await loginAs(db, { keySetId, balance: 5_000 });

    const expectedPrice = priceOf(
      { model: "seedream-5.5", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      catalog.priceTable,
    );

    const res = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "стикер кота",
        modelId: "seedream-5.5",
        resolution: "1K",
        aspect: "1:1",
        background: "transparent",
        count: 1,
        referenceIds: [],
        expectedPrice,
      }),
    );
    expect(res.status).toBe(201);
    const genId = (await res.json()).generation.id as string;

    jobs.kick();
    await jobs.idle();
    for (let i = 0; i < 15; i++) {
      const [g] = await db.select().from(generations).where(eq(generations.id, genId));
      if (g?.status === "completed") break;
      timers.fireNext();
      await jobs.idle();
    }

    const [genRow] = await db.select().from(generations).where(eq(generations.id, genId));
    expect(genRow?.status).toBe("completed");
    const taskRows = await db.select().from(providerTasks).where(eq(providerTasks.generationId, genId));
    expect(taskRows[0]?.externalId).toBe("flow:fl_s55_1:sess_s55_1");

    const resultRows = await db.select().from(results).where(eq(results.generationId, genId));
    expect(resultRows).toHaveLength(1);
    expect(resultRows[0]?.status).toBe("ready");
    expect(resultRows[0]?.providerImageUuid).toBe("gen_s55_42");

    expect(fetchMediaCalls).toEqual([
      { url: "https://storage.googleapis.com/fake-el-results/s55_42.webp", useOauth: false },
    ]);
    expect(seenToolCalls).toEqual([
      {
        name: "creative_generate_image",
        args: {
          model_id: "bytedance-seedream-5.5",
          prompt: "стикер кота",
          generations_count: 1,
          model_parameters: {
            aspect_ratio: "1:1",
            resolution: "1K",
            background: "transparent",
          },
        },
      },
      {
        name: "creative_get_flow_run_status",
        args: { flow_id: "fl_s55_1", session_ids: ["sess_s55_1"] },
      },
      {
        name: "creative_get_flow_run_status",
        args: { flow_id: "fl_s55_1", session_ids: ["sess_s55_1"] },
      },
      {
        name: "creative_get_generations",
        args: { flow_id: "fl_s55_1", generation_ids: ["gen_s55_42"] },
      },
    ]);
  });

  it("живой flow-протокол + POST /mcp/upload-media: Seedance 2.6 с референсом и кадрами (first/last) + Seedream 5.5 с референсом + карантин прокси", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T12:00:00Z"));
    const timers = createManualTimers(clock);
    const seenToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const uploadedBinaries: Array<{ targetUrl: string; contentType: string; bytes: number }> = [];
    const fetchMediaCalls: Array<{ url: string; useOauth: unknown }> = [];

    let assetSeq = 0;
    let flowSeq = 0;
    let nodeSeq = 0;
    const flowMeta = new Map<string, { kind: "image" | "video"; genId: string; url: string; mime: string }>();

    const FULL_LIVE_TOOLS = [
      {
        name: "creative_generate_image",
        inputSchema: {
          type: "object",
          properties: { prompt: { type: "string" }, model_id: { type: "string" }, model_parameters: { type: "object" }, generations_count: { type: "integer" } },
          required: ["prompt", "model_id"],
        },
      },
      {
        name: "creative_generate_video",
        inputSchema: {
          type: "object",
          properties: { prompt: { type: "string" }, model_id: { type: "string" }, model_parameters: { type: "object" }, generations_count: { type: "integer" } },
          required: ["prompt", "model_id"],
        },
      },
      {
        name: "creative_create_asset_upload",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } },
          required: ["name", "mime_type", "file_size"],
        },
      },
      {
        name: "creative_finalize_asset_upload",
        inputSchema: { type: "object", properties: { asset_id: { type: "string" } }, required: ["asset_id"] },
      },
      { name: "creative_create_flow", inputSchema: { type: "object", properties: {} } },
      {
        name: "creative_add_flow_asset_node",
        inputSchema: {
          type: "object",
          properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } },
          required: ["flow_id", "modality", "content_asset_id"],
        },
      },
      {
        name: "creative_add_flow_node",
        inputSchema: {
          type: "object",
          properties: {
            flow_id: { type: "string" },
            node_type: { type: "string" },
            model_id: { type: "string" },
            prompt: { type: "string" },
            model_parameters: { type: "object" },
          },
          required: ["flow_id", "node_type", "model_id"],
        },
      },
      {
        name: "creative_connect_flow_nodes",
        inputSchema: { type: "object", properties: { flow_id: { type: "string" }, edges: { type: "array" } }, required: ["flow_id", "edges"] },
      },
      {
        name: "creative_run_flow_nodes",
        inputSchema: {
          type: "object",
          properties: { flow_id: { type: "string" }, node_ids: { type: "array" }, generations_count: { type: "integer" } },
          required: ["flow_id", "node_ids"],
        },
      },
      {
        name: "creative_get_flow_run_status",
        inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } }, required: ["flow_id", "session_ids"] },
      },
      {
        name: "creative_get_generations",
        inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } }, required: ["flow_id", "generation_ids"] },
      },
    ];

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (rpc.method === "initialize") {
          return {
            httpStatus: 200,
            headers: { "mcp-session-id": "sess-flow-int" },
            body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } },
          };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: FULL_LIVE_TOOLS } } };
        }
        if (rpc.method === "tools/call") {
          const name = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          seenToolCalls.push({ name, args });

          const ok = (payload: unknown) => ({
            httpStatus: 200,
            body: { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } },
          });

          if (name === "creative_create_asset_upload") {
            const assetId = `ast_int_${++assetSeq}`;
            return ok({
              asset_id: assetId,
              upload_url: `https://elevenlabsusercontent.com/uploads/${assetId}?sig=int`,
              max_file_size_bytes: 50_000_000,
            });
          }
          if (name === "creative_finalize_asset_upload") {
            return ok({ asset_id: args.asset_id, status: "ready" });
          }
          if (name === "creative_create_flow") {
            return ok({ flow_id: `fl_int_${++flowSeq}` });
          }
          if (name === "creative_add_flow_asset_node") {
            return ok({ node_id: `n_asset_${++nodeSeq}` });
          }
          if (name === "creative_add_flow_node") {
            const flowId = String(args.flow_id);
            const isVideo = args.node_type === "video-generation";
            const genId = `gen_int_${flowId}`;
            flowMeta.set(flowId, {
              kind: isVideo ? "video" : "image",
              genId,
              url: isVideo
                ? `https://storage.googleapis.com/fake-el-results/${genId}.mp4`
                : `https://storage.googleapis.com/fake-el-results/${genId}.webp`,
              mime: isVideo ? "video/mp4" : "image/webp",
            });
            return ok({ node_id: `n_gen_${++nodeSeq}` });
          }
          if (name === "creative_connect_flow_nodes") {
            return ok({ ok: true });
          }
          if (name === "creative_run_flow_nodes") {
            const flowId = String(args.flow_id);
            return ok({ flow_id: flowId, session_ids: [`sess_${flowId}`], url: `https://elevenlabs.io/app/flows/${flowId}` });
          }
          if (name === "creative_get_flow_run_status") {
            const flowId = String(args.flow_id);
            const meta = flowMeta.get(flowId)!;
            return ok({
              flow_id: flowId,
              sessions: [{ session_id: `sess_${flowId}`, status: "finished", generation_ids: [meta.genId] }],
            });
          }
          if (name === "creative_get_generations") {
            const flowId = String(args.flow_id);
            const meta = flowMeta.get(flowId)!;
            return ok({
              generations: [
                {
                  generation_id: meta.genId,
                  status: "completed",
                  full_res_url: meta.url,
                  mime_type: meta.mime,
                  credits_used: meta.kind === "video" ? 1200 : 122,
                },
              ],
            });
          }
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
      uploadMediaHandler: (_profile, input) => {
        uploadedBinaries.push({ targetUrl: input.targetUrl, contentType: input.contentType, bytes: input.body.byteLength });
        return { httpStatus: 200, body: { ok: true, status: 200, bytes_uploaded: input.body.byteLength } };
      },
      fetchMediaHandler: (_profile, body) => {
        const payload = (body ?? {}) as { url?: string; use_oauth?: unknown };
        fetchMediaCalls.push({ url: String(payload.url ?? ""), useOauth: payload.use_oauth });
        if (String(payload.url).endsWith(".mp4")) {
          return { httpStatus: 200, contentType: "video/mp4", body: SAMPLE_VIDEO_BYTES };
        }
        return { httpStatus: 200, contentType: "image/webp", body: SAMPLE_IMAGE_BYTES };
      },
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_mcp_flow_refs";
    const gatewayToken = "adb_mcp_flow_refs_tok";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP Flow Refs",
      proxy: "http://user:pass@203.0.113.61:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.61",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({
      imageProvider: "elevenlabs",
      antidebot: {
        baseUrl: fake.baseUrl,
        apiToken: fake.masterToken,
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Flow Refs Набор",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    const registry = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0, minVideoPollIntervalMs: 0 },
    });
    const { app, deps } = createTestApp(db, { config, clock, keySets: registry });
    const jobs = createGenerationJobs({ ...deps, timers });
    cleanups.push(() => jobs.stop());

    const access = (await registry.access(keySetId))!;
    const catalog = providerCatalog(access);
    const user = await loginAs(db, { keySetId, balance: 200_000 });

    const uploadRefImage = async (name: string) => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array(SAMPLE_LARGE_IMAGE_BYTES)], name, { type: "image/webp" }));
      const res = await app.request("/api/references", { method: "POST", headers: user.headers, body: form });
      expect([200, 201]).toContain(res.status);
      return referenceSchema.parse(await res.json());
    };

    const ref1 = await uploadRefImage("ref1.webp");
    const ref2 = await uploadRefImage("ref2.webp");

    // 1. Seedream 5.5 с референсом
    const imgPrice = priceOf(
      { model: "seedream-5.5", resolution: "1K", aspect: "1:1", referenceCount: 1 },
      1,
      catalog.priceTable,
    );
    const imgRes = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        clientId: crypto.randomUUID(),
        prompt: "яблоко в золоте",
        modelId: "seedream-5.5",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [ref1.id],
        expectedPrice: imgPrice,
      }),
    );
    expect(imgRes.status).toBe(201);
    const imgGenId = (await imgRes.json()).generation.id as string;

    // 2. Seedance 2.6 с картинкой-референсом
    const sd26Model = catalog.video.find((m) => m.id === "seedance-2.6")!;
    const ref1FrameInfo = { id: ref1.id, width: ref1.width ?? 64, height: ref1.height ?? 64 };
    const ref2FrameInfo = { id: ref2.id, width: ref2.width ?? 64, height: ref2.height ?? 64 };
    const vidRefPlan = planVideo(
      sd26Model,
      { frames: {}, references: [ref1FrameInfo], duration: 5, resolution: "720p", aspect: "16:9", sound: false, count: 1 },
      videoPricing(1),
    );
    const vidRefRes = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        kind: "video",
        clientId: crypto.randomUUID(),
        prompt: "яблоко крутится",
        modelId: "seedance-2.6",
        duration: 5,
        resolution: "720p",
        aspect: "16:9",
        sound: false,
        count: 1,
        referenceIds: [ref1.id],
        expectedPrice: vidRefPlan.price.total,
      }),
    );
    expect(vidRefRes.status).toBe(201);
    const vidRefGenId = (await vidRefRes.json()).generation.id as string;

    // 3. Seedance 2.6 с первым и последним кадром
    const vidFramesPlan = planVideo(
      sd26Model,
      { frames: { first: ref1FrameInfo, last: ref2FrameInfo }, references: [], duration: 5, resolution: "720p", aspect: "16:9", sound: false, count: 1 },
      videoPricing(1),
    );
    const vidFramesRes = await app.request(
      "/api/generations",
      jsonRequest(user.headers, {
        kind: "video",
        clientId: crypto.randomUUID(),
        prompt: "переход между кадрами",
        modelId: "seedance-2.6",
        duration: 5,
        resolution: "720p",
        aspect: "16:9",
        sound: false,
        count: 1,
        firstFrameId: ref1.id,
        lastFrameId: ref2.id,
        referenceIds: [],
        expectedPrice: vidFramesPlan.price.total,
      }),
    );
    expect(vidFramesRes.status).toBe(201);
    const vidFramesGenId = (await vidFramesRes.json()).generation.id as string;

    // Прогоняем очередь до завершения всех трёх генераций
    jobs.kick();
    await jobs.idle();
    for (let i = 0; i < 20; i++) {
      const rows = await db
        .select({ id: generations.id, status: generations.status })
        .from(generations)
        .where(inArray(generations.id, [imgGenId, vidRefGenId, vidFramesGenId]));
      if (rows.every((r) => r.status === "completed")) break;
      timers.fireNext();
      await jobs.idle();
    }

    const doneRows = await db
      .select({ id: generations.id, status: generations.status })
      .from(generations)
      .where(inArray(generations.id, [imgGenId, vidRefGenId, vidFramesGenId]));
    expect(doneRows.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);

    // Все 3 задачи вернули flow:<id>:<session> и скачали результат через /fetch-media
    const tasks = await db
      .select({ externalId: providerTasks.externalId })
      .from(providerTasks)
      .where(inArray(providerTasks.generationId, [imgGenId, vidRefGenId, vidFramesGenId]));
    expect(tasks.every((t) => typeof t.externalId === "string" && /^flow:fl_int_\d+:sess_fl_int_\d+$/.test(t.externalId))).toBe(true);
    expect(fetchMediaCalls).toHaveLength(3);

    // Загрузка файлов шла строго через POST /mcp/upload-media сырыми байтами (1 для img + 1 для vidRef + 1 дедуплицированный для двух одинаковых кадров? Нет, у ref1/ref2 одинаковый файл, но может быть разный dataUri или одинаковый — минимум 3 загрузки)
    expect(uploadedBinaries.length).toBeGreaterThanOrEqual(3);
    for (const up of uploadedBinaries) {
      expect(up.targetUrl).toMatch(/^https:\/\/elevenlabsusercontent\.com\/uploads\/ast_int_\d+\?sig=int$/);
      expect(up.contentType).toMatch(/^image\//);
      expect(up.bytes).toBeGreaterThan(0);
    }

    // Проверяем все созданные узлы генерации: ни в одном model_parameters нет референсов/кадров!
    const genNodes = seenToolCalls.filter((c) => c.name === "creative_add_flow_node");
    expect(genNodes).toHaveLength(3);
    for (const node of genNodes) {
      const mp = node.args.model_parameters as Record<string, unknown>;
      expect(mp.images).toBeUndefined();
      expect(mp.reference_images).toBeUndefined();
      expect(mp.start_frame).toBeUndefined();
      expect(mp.end_frame).toBeUndefined();
      expect(mp.videos).toBeUndefined();
      expect(mp.audios).toBeUndefined();
    }

    // Проверяем порты соединений для всех трёх потоков
    const connectPorts = seenToolCalls
      .filter((c) => c.name === "creative_connect_flow_nodes")
      .map((c) => (c.args.edges as Array<{ target_port: string }>).map((e) => e.target_port));
    expect(connectPorts).toEqual(
      expect.arrayContaining([
        ["images"],
        ["reference_images"],
        ["start_frame", "end_frame"],
      ]),
    );

    // Проверка карантина прокси на POST /api/profiles/:id/mcp/upload-media в fake-antidebot
    fake.profiles.get(profileId)!.mcpStatus = "quarantined";
    const adapter = registry.adapter("elevenlabs", keySetId)!;
    await expect(adapter.uploadMedia(`data:image/webp;base64,${SAMPLE_IMAGE_BYTES.toString("base64")}`)).rejects.toThrow(
      /временно недоступен/i,
    );
  });

  it("db-coordinator продлевает busyUntil пока holder держит слот, проверяет владение и не запускает работу при удалённом наборе (FK 23503)", async () => {
    const db = testDb.current.db;
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({ id: keySetId, name: "Coord Test", enabled: true, elevenlabsMode: "mcp" });

    const coord = createDbMcpCoordinator({ db, keySetId, leaseMs: 90, renewIntervalMs: 25 });
    let initialBusyUntil = 0;
    let renewedBusyUntil = 0;
    let ownedDuringWork = false;
    let ownedAfterStolen = true;

    await coord.run("submit", async (lease) => {
      const [row1] = await db.select().from(mcpPacingSlots).where(eq(mcpPacingSlots.keySetId, keySetId));
      initialBusyUntil = row1!.busyUntil!.getTime();
      await new Promise((r) => setTimeout(r, 110));
      const [row2] = await db.select().from(mcpPacingSlots).where(eq(mcpPacingSlots.keySetId, keySetId));
      renewedBusyUntil = row2!.busyUntil!.getTime();
      ownedDuringWork = await (lease?.owns() ?? Promise.resolve(false));

      // Имитируем перехват слота другой копией — owns() должен вернуть false
      await db.update(mcpPacingSlots).set({ holderId: "other-holder" }).where(eq(mcpPacingSlots.keySetId, keySetId));
      ownedAfterStolen = await (lease?.owns() ?? Promise.resolve(true));
    });

    expect(renewedBusyUntil).toBeGreaterThan(initialBusyUntil);
    expect(ownedDuringWork).toBe(true);
    expect(ownedAfterStolen).toBe(false);

    // Несуществующий keySetId (FK 23503) — работа НЕ должна выполняться без слота
    const missingCoord = createDbMcpCoordinator({ db, keySetId: crypto.randomUUID(), leaseMs: 90 });
    let ranWithoutSlot = false;
    await expect(
      missingCoord.run("submit", async () => {
        ranWithoutSlot = true;
        return "ok";
      }),
    ).rejects.toThrow();
    expect(ranWithoutSlot).toBe(false);
  });

  it("db-coordinator: просроченный владелец не может продлить слот через lease.owns() и не перебивает нового владельца", async () => {
    const db = testDb.current.db;
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({ id: keySetId, name: "Coord Expired Lease", enabled: true, elevenlabsMode: "mcp" });

    let fakeNow = 1_700_000_000_000;
    const coord = createDbMcpCoordinator({ db, keySetId, leaseMs: 1_000, renewIntervalMs: 0, now: () => fakeNow });

    let ownedBeforeExpiry = false;
    let ownedAfterExpiry = true;
    await coord.run("submit", async (lease) => {
      ownedBeforeExpiry = await (lease?.owns() ?? Promise.resolve(false));
      // Имитируем просрочку аренды (busyUntil уже в прошлом, но holderId ещё наш)
      fakeNow += 2_000;
      ownedAfterExpiry = await (lease?.owns() ?? Promise.resolve(true));
    });

    expect(ownedBeforeExpiry).toBe(true);
    expect(ownedAfterExpiry).toBe(false);
  });

  it("Audit12 Task1: при обрыве ответа на creative_run_flow_nodes внешний flow_id уже сохранён в provider_tasks и verifySubmitting восстанавливает готовую картинку", async () => {
    const db = testDb.current.db;
    const FLOW_TOOLS = [
      { name: "creative_create_asset_upload", inputSchema: { type: "object", properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } } },
      { name: "creative_finalize_asset_upload", inputSchema: { type: "object", properties: { asset_id: { type: "string" } } } },
      { name: "creative_create_flow", inputSchema: { type: "object", properties: {} } },
      { name: "creative_add_flow_asset_node", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } } } },
      { name: "creative_add_flow_node", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, node_type: { type: "string" }, model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_connect_flow_nodes", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, edges: { type: "array" } } } },
      { name: "creative_run_flow_nodes", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, node_ids: { type: "array" }, generations_count: { type: "integer" } } } },
      { name: "creative_get_flow_run_status", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } }, required: ["flow_id", "session_ids"] } },
      { name: "creative_get_generations", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } }, required: ["flow_id", "generation_ids"] } },
    ];

    const seenGenCalls: Array<Record<string, unknown>> = [];
    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (rpc.method === "initialize") {
          return { httpStatus: 200, headers: { "mcp-session-id": "sess-flow-uncertain" }, body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } } };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: FLOW_TOOLS } } };
        if (rpc.method === "tools/call") {
          const name = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          const ok = (payload: unknown) => ({ httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } } });
          if (name === "creative_create_asset_upload") return ok({ asset_id: "ast_u1", upload_url: "https://elevenlabsusercontent.com/uploads/ast_u1?sig=ok" });
          if (name === "creative_finalize_asset_upload") return ok({ asset_id: "ast_u1", status: "ready" });
          if (name === "creative_create_flow") return ok({ flow_id: "fl_uncertain_55" });
          if (name === "creative_add_flow_asset_node") return ok({ node_id: "node_a1" });
          if (name === "creative_add_flow_node") return ok({ node_id: "node_g1" });
          if (name === "creative_connect_flow_nodes") return ok({ ok: true });
          if (name === "creative_run_flow_nodes") {
            // Имитируем 502/обрыв ответа после того, как ElevenLabs мог принять запуск flow
            return { httpStatus: 502, body: { error: "bad_gateway" } };
          }
          if (name === "creative_get_generations") {
            seenGenCalls.push(args);
            // Строгая валидация схемы: обязательный generation_ids (массив) должен присутствовать!
            if (!Array.isArray(args.generation_ids)) {
              return {
                httpStatus: 200,
                body: { jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "Missing required parameter: generation_ids" }] } },
              };
            }
            return ok({
              generations: [
                {
                  generation_id: "gen_u55",
                  status: "completed",
                  full_res_url: "https://storage.googleapis.com/fake-el-results/u55.webp",
                  mime_type: "image/webp",
                },
              ],
            });
          }
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
      fetchMediaHandler: () => ({ httpStatus: 200, contentType: "image/webp", body: SAMPLE_IMAGE_BYTES }),
      uploadMediaHandler: () => ({ httpStatus: 200, body: { ok: true, status: 200 } }),
    });
    cleanups.push(() => fake.close());

    const profileId = "prof_flow_uncertain";
    const gatewayToken = "adb_mcp_flow_uncertain_tok";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "Flow Uncertain",
      proxy: "http://user:pass@203.0.113.59:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.59",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({
      databaseUrl: testDb.current.url,
      imageProvider: "elevenlabs",
      antidebot: {
        baseUrl: fake.baseUrl,
        apiToken: fake.masterToken,
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Flow Uncertain",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, gatewayToken),
      elevenlabsMcpLastStatus: "connected",
    });

    const clock = createManualClock(new Date("2026-12-22T10:00:00Z"));
    const timers = createManualTimers(clock);
    const keySetsReg = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 100 },
    });
    const { app, deps } = createTestApp(db, { config, clock, keySets: keySetsReg });
    const session = await loginAs(db, { balance: 10_000, keySetId });

    // Загружаем референс, чтобы генерация пошла через flow-протокол
    const form = new FormData();
    form.append("file", new File([new Uint8Array(SAMPLE_LARGE_IMAGE_BYTES)], "ref.webp", { type: "image/webp" }));
    const upRes = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
    expect([200, 201]).toContain(upRes.status);
    const ref = referenceSchema.parse(await upRes.json());

    const settings = await loadServiceSettings(db);
    const catalog = providerCatalog({ elevenlabs: { prices: settings.elevenlabsPrices } });
    const expectedPrice = priceOf({ model: "seedream-5.5", resolution: "1K", aspect: "1:1", referenceCount: 1 }, 1, catalog.priceTable);

    const launchRes = await app.request(
      "/api/generations",
      jsonRequest(session.headers, {
        prompt: "стилизованный портрет",
        modelId: "seedream-5.5",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [ref.id],
        clientId: crypto.randomUUID(),
        expectedPrice,
      }),
    );
    expect(launchRes.status).toBe(201);
    const { generation: launched } = (await launchRes.json()) as { generation: { id: string } };

    const jobs = createGenerationJobs({ ...deps, timers });
    cleanups.push(() => jobs.stop());
    jobs.kick();
    await jobs.idle();

    // После 502 на runFlowNodes задача осталась в submitting, но externalId уже записан как flow:fl_uncertain_55
    const [taskBeforeVerify] = await db.select().from(providerTasks).where(eq(providerTasks.generationId, launched.id));
    expect(taskBeforeVerify?.status).toBe("submitting");
    expect(taskBeforeVerify?.externalId).toBe("flow:fl_uncertain_55");

    // Запускаем запланированный pollPass (verifySubmitting) → восстанавливает готовую картинку без возврата кредитов
    timers.fireNext();
    await jobs.idle();

    const [genAfter] = await db.select().from(generations).where(eq(generations.id, launched.id));
    expect(genAfter?.status).toBe("completed");
    const [resAfter] = await db.select().from(results).where(eq(results.generationId, launched.id));
    expect(resAfter?.status).toBe("ready");
    const [userAfter] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id));
    expect(userAfter?.balance).toBe(10_000 - expectedPrice);
    expect(seenGenCalls).toEqual([{ flow_id: "fl_uncertain_55", generation_ids: [] }]);
  });

  it("Audit13 Task8: db-coordinator проверяет beforeSubmit на редком таймере TOUCH_EVERY_MS и сразу выходит через onCancelled без ожидания освобождения слота", async () => {
    const db = testDb.current.db;
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({ id: keySetId, name: "Coord Cancel Wait", enabled: true, elevenlabsMode: "mcp" });

    let fakeNow = 1_700_000_000_000;
    // Занимаем слот чужим владельцем на 60 секунд
    await db.insert(mcpPacingSlots).values({
      keySetId,
      holderId: "other-busy-holder",
      busyUntil: new Date(fakeNow + 60_000),
      nextSubmitAt: null,
    });

    let beforeSubmitCalls = 0;
    let cancelled = false;
    let workCalled = false;
    const coord = createDbMcpCoordinator({
      db,
      keySetId,
      leaseMs: 60_000,
      maxWaitMs: 1_000,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
    });

    const outcome = await coord.run(
      "submit",
      async () => {
        workCalled = true;
        return "done";
      },
      {
        beforeSubmit: async () => {
          beforeSubmitCalls += 1;
          // Начальная проверка — true, а через 15с задача отменена
          return fakeNow < 1_700_000_000_000 + 15_000;
        },
        onCancelled: () => {
          cancelled = true;
          return "cancelled";
        },
      },
    );

    expect(outcome).toBe("cancelled");
    expect(cancelled).toBe(true);
    expect(workCalled).toBe(false);
    // Выход произошёл на ~15с (не ждали 60с освобождения слота) и beforeSubmit не дёргали на каждом тике
    expect(fakeNow - 1_700_000_000_000).toBeLessThan(20_000);
    expect(beforeSubmitCalls).toBe(2);
  });

  it("Audit14A Task1 (astra#1, codex#1): готовая картинка А принимается сразу до дедлайна, пока опрос задачи Б в том же наборе зависает дольше дедлайна А", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-23T10:00:00Z"));
    const timers = createManualTimers(clock);

    let releaseTaskB!: () => void;
    const taskBGate = new Promise<void>((resolve) => (releaseTaskB = resolve));
    let taskBPollStarted!: () => void;
    const taskBPollStartedPromise = new Promise<void>((resolve) => (taskBPollStarted = resolve));
    let seq = 0;
    const runIds = new Map<string, string>();

    const fake = await startFakeAntidebotServer({
      mcpHandler: async (_profile, body) => {
        const rpc = (body ?? {}) as { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (rpc.method === "initialize") {
          return {
            httpStatus: 200,
            headers: { "mcp-session-id": "sess-stream-a14" },
            body: { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } },
          };
        }
        if (rpc.method === "notifications/initialized") return { httpStatus: 202, body: null };
        if (rpc.method === "tools/list") {
          return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: { tools: MCP_TOOLS } } };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
          const prompt = String(rpc.params.arguments?.prompt ?? "");
          const extId = `mcp_stream_${++seq}`;
          runIds.set(prompt, extId);
          return {
            httpStatus: 200,
            body: {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: extId, status: "pending" }) }] },
            },
          };
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
          const id = String(rpc.params.arguments?.flow_run_id ?? "");
          if (id === runIds.get("картинка А")) {
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        flow_run_id: id,
                        status: "completed",
                        content_url: `https://storage.googleapis.com/fake-el-results/${id}.webp`,
                        content_mime_type: "image/webp",
                      }),
                    },
                  ],
                },
              },
            };
          }
          if (id === runIds.get("зависшая Б")) {
            taskBPollStarted();
            await taskBGate;
            return {
              httpStatus: 200,
              body: {
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        flow_run_id: id,
                        status: "processing",
                      }),
                    },
                  ],
                },
              },
            };
          }
        }
        return { httpStatus: 200, body: { jsonrpc: "2.0", id: rpc.id, result: {} } };
      },
      fetchMediaHandler: () => ({ httpStatus: 200, contentType: "image/webp", body: SAMPLE_IMAGE_BYTES }),
    });
    cleanups.push(() => {
      releaseTaskB();
      return fake.close();
    });

    const profileId = "prof_stream_a14";
    const gatewayToken = "adb_mcp_stream_a14_tok";
    fake.profiles.set(profileId, {
      id: profileId,
      name: "MCP Stream A14",
      proxy: "http://user:pass@203.0.113.62:8080",
      platform_os: "linux",
      keep_open: false,
      running: false,
      openedUrls: [],
      proxyStatus: "ok",
      proxyExitIp: "203.0.113.62",
      proxyCountry: "DE",
      mcpStatus: "connected",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      hasRefreshToken: true,
      gatewayToken,
      lastError: null,
      pendingExpiresAt: null,
    });

    const config = testConfig({
      imageProvider: "elevenlabs",
      generationTimeoutMs: 120_000,
      antidebot: {
        baseUrl: fake.baseUrl,
        apiToken: fake.masterToken,
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Stream A14",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipherOf(config), keySetId, gatewayToken),
      elevenlabsMcpMaxUsers: 2,
      elevenlabsMcpLastStatus: "connected",
    });

    const registry = createKeySetRegistry({
      config,
      db,
      mcpOptions: { submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0, minPollIntervalMs: 0 },
    });
    const { app, deps } = createTestApp(db, { config, clock, keySets: registry });
    const jobs = createGenerationJobs({ ...deps, timers, safetySweepMs: 25_000 });
    cleanups.push(() => {
      releaseTaskB();
      return jobs.stop();
    });

    const user = await loginAs(db, { keySetId, balance: 10_000 });
    const catalog = providerCatalog((await registry.access(keySetId))!);
    const imgPrice = priceOf(
      { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 },
      1,
      catalog.priceTable,
    );

    const launchImg = async (prompt: string) => {
      const res = await app.request(
        "/api/generations",
        jsonRequest(user.headers, {
          clientId: crypto.randomUUID(),
          prompt,
          modelId: "gpt-image-2.5-flare",
          quality: "low",
          resolution: "1K",
          aspect: "1:1",
          count: 1,
          referenceIds: [],
          expectedPrice: imgPrice,
        }),
      );
      expect(res.status).toBe(201);
      return (await res.json()).generation.id as string;
    };

    const idA = await launchImg("картинка А");
    const idB = await launchImg("зависшая Б");

    // Укорачиваем дедлайн А до 20 секунд (Б остаётся со 120 с)
    await db.update(generations).set({ deadlineAt: new Date(clock.ms() + 20_000) }).where(eq(generations.id, idA));

    await jobs.start();
    await jobs.idle();
    expect((await db.select().from(generations).where(eq(generations.id, idA)))[0]?.status).toBe("running");
    expect((await db.select().from(generations).where(eq(generations.id, idB)))[0]?.status).toBe("running");

    // Запускаем первый опрос (через 2 с): А отвечает сразу, затем опрос переходит к Б и зависает на taskBGate
    try {
      timers.fireNext();
      await taskBPollStartedPromise;

      // Пока Б ещё висит в запросе статуса, А уже должна быть принята как completed / ready!
      const [genABeforeExpiry] = await db.select().from(generations).where(eq(generations.id, idA));
      expect(genABeforeExpiry?.status).toBe("completed");
      const [resABeforeExpiry] = await db.select().from(results).where(eq(results.generationId, idA));
      expect(resABeforeExpiry?.status).toBe("ready");

      // Сдвигаем часы за дедлайн А (+30 с) и даём сработать safetySweep (expireOverdue), пока Б всё ещё висит
      clock.advance(30_000);
      timers.fireNext();
    } finally {
      releaseTaskB();
      await jobs.idle();
    }

    const [genAAfter] = await db.select().from(generations).where(eq(generations.id, idA));
    const [resAAfter] = await db.select().from(results).where(eq(results.generationId, idA));
    expect(genAAfter?.status).toBe("completed");
    expect(resAAfter?.status).toBe("ready");
    const refundsA = await db.select().from(creditOperations).where(eq(creditOperations.generationId, idA));
    expect(refundsA.filter((c) => c.kind === "refund")).toHaveLength(0);
  });
});
