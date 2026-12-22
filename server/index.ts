// Точка входа сервера: настройки → база → модули → HTTP/WS → мягкая остановка (zero-downtime).
import { existsSync, readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { getCookie } from "hono/cookie";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import * as access from "./access/index.ts";
import { closeAllVncSockets, createAntidebotVncUpgradeHandler } from "./admin/antidebot-vnc.ts";
import * as antidebot from "./antidebot/index.ts";
import { createApp } from "./app.ts";
import { readClientBuild } from "./client-build.ts";
import { loadConfig } from "./config.ts";
import { connectDatabase, runMigrations } from "./db/client.ts";
import { createNotifier } from "./db/notify.ts";
import { systemClock, type App, type AppDeps } from "./deps.ts";
import { configureErrorLog, flushErrorLog, flushErrorLogSync, logError, logWarning } from "./error-log/index.ts";
import * as events from "./events/index.ts";
import * as feed from "./feed/index.ts";
import * as files from "./files/index.ts";
import * as generation from "./generation/index.ts";
import { createLifecycle } from "./http/lifecycle.ts";
import { mountStudioPage, type StudioPageHooks } from "./http/studio-page.ts";
import * as imageEdit from "./image-edit/index.ts";
import { createKeySetRegistry } from "./key-sets/registry.ts";
import { bindServiceSettingsNotifier } from "./service-settings/index.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const config = loadConfig();
configureErrorLog(config.errorLog);
if (config.outboundProxyUrl) {
  const globals = globalThis as Record<symbol, unknown>;
  const d1 = globals[Symbol.for("undici.globalDispatcher.1")];
  const d2 = globals[Symbol.for("undici.globalDispatcher.2")];
  const envProxyActive = d1?.constructor?.name === "EnvHttpProxyAgent" || d2?.constructor?.name === "EnvHttpProxyAgent";
  if (!envProxyActive) {
    try {
      const httpProxy = (process.env.HTTP_PROXY ?? process.env.http_proxy)?.trim() || config.outboundProxyUrl;
      setGlobalDispatcher(
        new EnvHttpProxyAgent({
          httpsProxy: config.outboundProxyUrl,
          httpProxy,
          noProxy: process.env.NO_PROXY ?? process.env.no_proxy ?? "localhost,127.0.0.1,::1",
        }),
      );
    } catch (error) {
      logError("config.outbound_proxy_failed", error, { module: "index" });
      flushErrorLogSync();
      throw error;
    }
  }
}
process.on("uncaughtExceptionMonitor", (error, origin) => { logError("process.uncaught", error, { details: { origin } }); flushErrorLogSync(); });

const database = connectDatabase(config.databaseUrl);
await runMigrations(database.db);
const signals = createNotifier(config.databaseUrl);
const keySets = createKeySetRegistry({ config, db: database.db, signals });
bindServiceSettingsNotifier(database.db, signals);
const lifecycle = createLifecycle();
const deps: AppDeps = {
  config, db: database.db, bus: events.createPostgresEventBus(signals), clock: systemClock, lifecycle,
  keySets, clientBuild: config.serveClient ? readClientBuild() : null,
};
await signals.ready();

const slowStartForTests: StudioPageHooks = {
  beforeStart: async (c) => {
    const ms = Number(getCookie(c, "inko_test_slow_start") ?? 0);
    if (ms > 0) await new Promise((r) => setTimeout(r, Math.min(ms, 30_000)));
  },
};

function mountClient(app: App, d: AppDeps) {
  app.use("/assets/*", async (c, next) => { await next(); if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable"); });
  app.use("/*", async (c, next) => {
    await next();
    if (c.res.ok && c.res.headers.get("content-type")?.startsWith("text/html") && !c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-cache");
  });
  mountStudioPage(app, d, readFileSync("./dist/index.html", "utf8"), d.config.testLogin ? slowStartForTests : {});
  app.use("/*", serveStatic({ root: "./dist" }));
  app.get("/assets/*", (c) => c.notFound());
  app.get("*", serveStatic({ path: "./dist/index.html" }));
}

const app = createApp(deps, {
  mountStatic: config.serveClient ? mountClient : undefined,
  beforeRoutes: config.testLogin
    ? (a) => a.use("/api/bootstrap", async (c, next) => { if (!c.req.query("start")) await slowStartForTests.beforeStart?.(c); return next(); })
    : undefined,
});

const firstAdmin = await access.ensureFirstAdmin(deps);
if (firstAdmin === "created" || firstAdmin === "promoted") console.log(`Первый админ: ${config.firstAdmin!.email}`);
if (firstAdmin === "skipped") logWarning("access.no_admin", "админов нет: задайте ADMIN_EMAIL и ADMIN_PASSWORD или выполните pnpm admin:create", { module: "access" });

const clearExpiredSessions = () => access.deleteExpiredSessions(deps.db, deps.clock.now()).catch((e) => logError("access.sessions_cleanup", e));
await clearExpiredSessions();
setInterval(clearExpiredSessions, 24 * 60 * 60 * 1000).unref();
await files.clearVideoWorkFolder(config);

generation.start(deps, signals);
imageEdit.startEditSaves(deps);
feed.start(deps);
antidebot.startKeepalive(deps);

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`InkoCreator: http://${info.address}:${info.port} (${config.nodeEnv})`);
});
server.on("upgrade", createAntidebotVncUpgradeHandler(deps));

const KEEP_LISTENING_MS = 5_000;
let stopping = false;

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  const startedAt = Date.now();
  console.log(`${signal}: копия уходит, доделывает начатое (до ${Math.round(config.shutdownDrainMs / 1000)} с)`);
  setTimeout(() => {
    logWarning("shutdown.drain_timeout", "остановка: время доделывания вышло, выход принудительно", { module: "index" });
    flushErrorLogSync();
    process.exit(1);
  }, config.shutdownDrainMs).unref();
  lifecycle.startDraining();
  await Promise.all([
    new Promise((r) => setTimeout(r, KEEP_LISTENING_MS)),
    generation.stop(), imageEdit.stopEditSaves(), feed.stop(), antidebot.stopKeepalive(),
  ]);
  closeAllVncSockets();
  await events.closeAll();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    const http = server as { closeIdleConnections?: () => void };
    http.closeIdleConnections?.();
  });
  await signals.close();
  await database.close();
  console.log(`остановка: доделано за ${Math.round((Date.now() - startedAt) / 1000)} с`);
  await flushErrorLog();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
