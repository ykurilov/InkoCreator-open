import http, { type IncomingMessage } from "node:http";
import net, { type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  ANTIDEBOT_VNC_UI_PATH,
  buildTargetUrl,
  closeAllVncSockets,
  createAntidebotVncUpgradeHandler,
  rewriteVncLocation,
} from "@server/admin/antidebot-vnc";
import { sessions, users } from "@server/db/schema";
import type { Clock } from "@server/deps";
import { createLifecycle } from "@server/http/lifecycle";
import { createTestApp, testConfig } from "../helpers/app";
import { startFakeVncServer } from "../helpers/fake-antidebot";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function startRealAppServer(
  options: {
    vncUrl?: string;
    vncBasicAuth?: string;
    trustProxy?: boolean;
    clock?: Clock;
    upgradeOptions?: { handshakeTimeoutMs?: number; sessionRecheckMs?: number };
  } = {},
) {
  const db = testDb.current.db;
  const lifecycle = createLifecycle();
  const config = testConfig({
    imageProvider: "fake",
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...(options.vncUrl
      ? {
          antidebot: {
            baseUrl: "http://127.0.0.1:19999",
            apiToken: "unused-in-vnc-test",
            vncUrl: options.vncUrl,
            ...(options.vncBasicAuth ? { vncBasicAuth: options.vncBasicAuth } : {}),
            mcpUrl: "https://api.elevenlabs.io/v1/mcp",
            oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
          },
        }
      : {}),
  });
  const { app, deps } = createTestApp(db, { config, lifecycle, ...(options.clock ? { clock: options.clock } : {}) });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  server.on("upgrade", createAntidebotVncUpgradeHandler(deps, options.upgradeOptions));
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once("listening", resolve);
  });
  cleanups.push(async () => {
    closeAllVncSockets();
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  const port = (server.address() as AddressInfo).port;
  return { db, deps, lifecycle, port, baseUrl: `http://127.0.0.1:${port}`, wsBaseUrl: `ws://127.0.0.1:${port}` };
}

function sendRawUpgrade(port: number, rawTarget: string, extraHeaders = ""): Promise<{ statusLine: string; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: "127.0.0.1", port }, () => {
      client.write(
        `GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
      );
    });
    let data = "";
    const timer = setTimeout(() => {
      client.destroy();
      resolve({ statusLine: data.split("\r\n")[0] ?? "", closed: false });
    }, 1500);
    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    client.on("close", () => {
      clearTimeout(timer);
      resolve({ statusLine: data.split("\r\n")[0] ?? "", closed: true });
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      if (data) resolve({ statusLine: data.split("\r\n")[0] ?? "", closed: true });
      else reject(err);
    });
  });
}

function connectWs(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ ws?: WebSocket; unexpectedStatus?: number }>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve({ ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ unexpectedStatus: res.statusCode });
    });
    ws.once("error", (err) => {
      // unexpected-response fires before error on HTTP rejection
      if (!/Unexpected server response/.test(err.message)) reject(err);
    });
  });
}

describe("Админский VNC-прокси Antidebot (HTTP + WebSocket)", () => {
  it("без ANTIDEBOT_VNC_URL отвечает 503 на HTTP и WS", async () => {
    const { db, baseUrl, wsBaseUrl } = await startRealAppServer();
    const admin = await loginAs(db, { role: "admin" });

    const httpRes = await fetch(`${baseUrl}/api/admin/antidebot/vnc/vnc.html`, { headers: admin.headers });
    expect(httpRes.status).toBe(503);

    const embedRes = await fetch(`${baseUrl}/api/admin/antidebot/vnc/embed.html`, { headers: admin.headers });
    expect(embedRes.status).toBe(503);

    const wsRes = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, admin.headers);
    expect(wsRes.unexpectedStatus).toBe(503);
  });

  it("отклоняет запросы без сессии (401) и от не-админа (403) для HTTP и WS", async () => {
    const fakeVnc = await startFakeVncServer({ expectedBasicAuth: "vncadmin:secret-pass" });
    cleanups.push(() => fakeVnc.close());
    const { db, baseUrl, wsBaseUrl } = await startRealAppServer({
      vncUrl: fakeVnc.baseUrl,
      vncBasicAuth: "vncadmin:secret-pass",
    });
    const regularUser = await loginAs(db, { role: "user" });

    // HTTP без сессии → 401
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/vnc.html`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/embed.html`)).status).toBe(401);
    // HTTP от обычного пользователя → 403
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/vnc.html`, { headers: regularUser.headers })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/embed.html`, { headers: regularUser.headers })).status).toBe(403);

    // WS без сессии → 401
    const wsAnon = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`);
    expect(wsAnon.unexpectedStatus).toBe(401);

    // WS от обычного пользователя → 403
    const wsUser = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, regularUser.headers);
    expect(wsUser.unexpectedStatus).toBe(403);

    // Ни один неавторизованный запрос не дошёл до upstream VNC
    expect(fakeVnc.httpRequests).toHaveLength(0);
    expect(fakeVnc.wsConnections).toHaveLength(0);
  });

  it("с сессией админа проксирует HTTP и WS с Basic Auth и без утечки cookie InkoCreator", async () => {
    const fakeVnc = await startFakeVncServer({ expectedBasicAuth: "vncadmin:secret-pass" });
    cleanups.push(() => fakeVnc.close());
    const { db, baseUrl, wsBaseUrl } = await startRealAppServer({
      vncUrl: fakeVnc.baseUrl,
      vncBasicAuth: "vncadmin:secret-pass",
    });
    const admin = await loginAs(db, { role: "admin" });

    // Корневой путь /api/admin/antidebot/vnc и /api/admin/antidebot/vnc/ делает 302 редирект на embed.html (без листинга каталога)
    expect(ANTIDEBOT_VNC_UI_PATH).toBe("/api/admin/antidebot/vnc/embed.html");
    const rootNoSlash = await fetch(`${baseUrl}/api/admin/antidebot/vnc`, { headers: admin.headers, redirect: "manual" });
    expect(rootNoSlash.status).toBe(302);
    expect(rootNoSlash.headers.get("location")).toBe(ANTIDEBOT_VNC_UI_PATH);

    const rootWithSlash = await fetch(`${baseUrl}/api/admin/antidebot/vnc/`, { headers: admin.headers, redirect: "manual" });
    expect(rootWithSlash.status).toBe(302);
    expect(rootWithSlash.headers.get("location")).toBe(ANTIDEBOT_VNC_UI_PATH);

    // Встроенная страница embed.html отдаётся напрямую сервером InkoCreator (200 text/html с RFB) и строгим CSP
    const embedRes = await fetch(`${baseUrl}/api/admin/antidebot/vnc/embed.html`, { headers: admin.headers });
    expect(embedRes.status).toBe(200);
    expect(embedRes.headers.get("content-type")).toContain("text/html");
    const csp = embedRes.headers.get("content-security-policy") ?? "";
    const host = new URL(baseUrl).host;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain(`connect-src ws://${host} wss://${host}`);
    expect(csp).not.toMatch(/connect-src[^;]*\bws:\s/);
    expect(csp).not.toMatch(/connect-src[^;]*'self'/);
    const embedBody = await embedRes.text();
    expect(embedBody).toContain('import RFB from "./core/rfb.js"');
    expect(embedBody).toContain("anko-vnc-paste");
    expect(fakeVnc.httpRequests).toHaveLength(0);

    // HTTP
    const httpRes = await fetch(`${baseUrl}/api/admin/antidebot/vnc/vnc.html?autoconnect=1`, { headers: admin.headers });
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toContain("noVNC mock path=/vnc.html?autoconnect=1");
    expect(fakeVnc.httpRequests).toHaveLength(1);
    expect(fakeVnc.httpRequests[0]!.headers.cookie).toBeUndefined();
    expect(fakeVnc.httpRequests[0]!.headers.authorization).toBe(`Basic ${Buffer.from("vncadmin:secret-pass").toString("base64")}`);

    // HTTP 204 и 304 проксируются без TypeError/500 (с пустым телом)
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/status-204`, { headers: admin.headers })).status).toBe(204);
    expect((await fetch(`${baseUrl}/api/admin/antidebot/vnc/status-304`, { headers: admin.headers })).status).toBe(304);

    // WebSocket
    const wsConn = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify?token=abc`, admin.headers);
    expect(wsConn.ws).toBeDefined();
    const ws = wsConn.ws!;
    const reply = new Promise<string>((resolve) => ws.once("message", (data) => resolve(data.toString())));
    ws.send("hello-vnc");
    expect(await reply).toBe("echo:hello-vnc");
    ws.close();

    expect(fakeVnc.wsConnections).toHaveLength(1);
    expect(fakeVnc.wsConnections[0]!.url).toBe("/websockify?token=abc");
    expect(fakeVnc.wsConnections[0]!.headers.cookie).toBeUndefined();
    expect(fakeVnc.wsConnections[0]!.headers.authorization).toBe(`Basic ${Buffer.from("vncadmin:secret-pass").toString("base64")}`);
  });

  it("ранний error на WS-сокете до завершения findSession не бросает uncaughtException и не создаёт upstream-запрос", async () => {
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());
    const { db, deps } = await startRealAppServer({ vncUrl: fakeVnc.baseUrl });
    const admin = await loginAs(db, { role: "admin" });

    const handler = createAntidebotVncUpgradeHandler(deps);
    const socket = new PassThrough();
    const fakeReq = {
      url: "/api/admin/antidebot/vnc/websockify",
      headers: {
        host: "127.0.0.1",
        cookie: admin.headers.cookie,
        upgrade: "websocket",
      },
    } as unknown as IncomingMessage;

    handler(fakeReq, socket, Buffer.alloc(0));
    // Эмулируем немедленный ECONNRESET сразу после входа в upgrade (пока findSession ещё идёт).
    expect(() => socket.emit("error", new Error("ECONNRESET"))).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));

    expect(socket.destroyed).toBe(true);
    expect(fakeVnc.wsConnections).toHaveLength(0);
  });

  it("closeAllVncSockets закрывает открытые WS-соединения при shutdown, а при draining новые upgrade получают 503", async () => {
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());
    const { db, lifecycle, wsBaseUrl } = await startRealAppServer({ vncUrl: fakeVnc.baseUrl });
    const admin = await loginAs(db, { role: "admin" });

    const wsConn = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, admin.headers);
    expect(wsConn.ws).toBeDefined();
    const ws = wsConn.ws!;
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));

    closeAllVncSockets();
    await closed;

    lifecycle.startDraining();
    const duringDrain = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, admin.headers);
    expect(duringDrain.unexpectedStatus).toBe(503);
  });

  it("блокирует path traversal (%2e%2e), переписывает абсолютный и относительный Location без утечки ANTIDEBOT_VNC_URL и проверяет trustProxy для x-forwarded-host", async () => {
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());

    // 1. buildTargetUrl и rewriteVncLocation
    expect(() => buildTargetUrl(`${fakeVnc.baseUrl}/novnc`, "/api/admin/antidebot/vnc/%2e%2e/secret", "")).toThrow();
    expect(() => buildTargetUrl(`${fakeVnc.baseUrl}/novnc`, "/api/admin/antidebot/vnc/..%2fsecret", "")).toThrow();
    expect(() => buildTargetUrl(`${fakeVnc.baseUrl}/novnc`, "/api/admin/antidebot/vnc/%252e%252e/secret", "")).toThrow();
    expect(rewriteVncLocation(`${fakeVnc.baseUrl}/novnc/vnc.html?a=1`, `${fakeVnc.baseUrl}/novnc`)).toBe(
      "/api/admin/antidebot/vnc/vnc.html?a=1",
    );
    expect(rewriteVncLocation("/novnc/vnc.html?b=2", `${fakeVnc.baseUrl}/novnc`)).toBe("/api/admin/antidebot/vnc/vnc.html?b=2");
    expect(rewriteVncLocation("vnc.html?c=3", `${fakeVnc.baseUrl}/novnc`)).toBe("/api/admin/antidebot/vnc/vnc.html?c=3");
    // Чужой origin, протокольно-относительный URL, опасные схемы и выход за basePath отклоняются (null)
    for (const bad of [
      "https://evil.example/phish",
      "//evil.example/phish",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "/\\evil.example",
      "../../secret",
      "/outside/secret",
      `${fakeVnc.baseUrl}/outside/secret`,
    ]) {
      expect(rewriteVncLocation(bad, `${fakeVnc.baseUrl}/novnc`), bad).toBeNull();
    }

    // 2. HTTP: редиректы и path traversal
    const { db, baseUrl, wsBaseUrl } = await startRealAppServer({
      vncUrl: `${fakeVnc.baseUrl}/novnc`,
      trustProxy: false,
    });
    const admin = await loginAs(db, { role: "admin" });

    const traversalRes = await fetch(`${baseUrl}/api/admin/antidebot/vnc/%252e%252e/admin`, {
      headers: admin.headers,
      redirect: "manual",
    });
    expect(traversalRes.status).toBe(400);

    // Сырой HTTP upgrade-запрос с %2e%2e (в обход клиентской нормализации URL в ws) → сервер отклоняет с 400
    const rawWsStatus = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(baseUrl);
      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: "/api/admin/antidebot/vnc/%2e%2e/admin",
        method: "GET",
        headers: {
          ...admin.headers,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("upgrade", (_res, sock) => {
        sock.destroy();
        resolve(101);
      });
      req.on("error", reject);
      req.end();
    });
    expect(rawWsStatus).toBe(400);
    expect(fakeVnc.httpRequests).toHaveLength(0);
    expect(fakeVnc.wsConnections).toHaveLength(0);

    const absRedir = await fetch(`${baseUrl}/api/admin/antidebot/vnc/redirect-abs`, {
      headers: admin.headers,
      redirect: "manual",
    });
    expect(absRedir.status).toBe(302);
    expect(absRedir.headers.get("location")).toBe("/api/admin/antidebot/vnc/vnc.html?from=abs");
    expect(absRedir.headers.get("location")).not.toContain(fakeVnc.baseUrl);

    const relRedir = await fetch(`${baseUrl}/api/admin/antidebot/vnc/redirect-rel`, {
      headers: admin.headers,
      redirect: "manual",
    });
    expect(relRedir.status).toBe(302);
    expect(relRedir.headers.get("location")).toBe("/api/admin/antidebot/vnc/vnc.html?from=rel");

    // Внешний редирект от upstream (https://evil.example/phish) не пробрасывается в Location
    const evilRedir = await fetch(`${baseUrl}/api/admin/antidebot/vnc/redirect-evil`, {
      headers: admin.headers,
      redirect: "manual",
    });
    expect(evilRedir.status).toBe(302);
    expect(evilRedir.headers.get("location")).toBeNull();

    // 3. x-forwarded-host при trustProxy: false игнорируется → 403
    const spoofed = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, {
      ...admin.headers,
      origin: "https://evil.example.com",
      "x-forwarded-host": "evil.example.com",
    });
    expect(spoofed.unexpectedStatus).toBe(403);

    // При trustProxy: true x-forwarded-host учитывается и в WS origin, и в connect-src CSP (а кривой заголовок игнорируется)
    const trusted = await startRealAppServer({ vncUrl: fakeVnc.baseUrl, trustProxy: true });
    const embedViaProxy = await fetch(`${trusted.baseUrl}/api/admin/antidebot/vnc/embed.html`, {
      headers: { ...admin.headers, "x-forwarded-host": "studio.example.com" },
    });
    expect(embedViaProxy.status).toBe(200);
    expect(embedViaProxy.headers.get("content-security-policy")).toContain("ws://studio.example.com wss://studio.example.com");

    const embedBadHeader = await fetch(`${trusted.baseUrl}/api/admin/antidebot/vnc/embed.html`, {
      headers: { ...admin.headers, "x-forwarded-host": "evil.com; script-src 'unsafe-eval'" },
    });
    expect(embedBadHeader.status).toBe(200);
    expect(embedBadHeader.headers.get("content-security-policy")).not.toContain("evil.com");
    expect(embedBadHeader.headers.get("content-security-policy")).not.toContain("unsafe-eval");

    const okViaProxy = await connectWs(`${trusted.wsBaseUrl}/api/admin/antidebot/vnc/websockify`, {
      ...admin.headers,
      origin: "https://studio.example.com",
      "x-forwarded-host": "studio.example.com",
    });
    expect(okViaProxy.ws).toBeDefined();
    okViaProxy.ws?.close();
  });

  it("malformed Upgrade URL (GET //[) возвращает 400, закрывает сокет и не роняет процесс", async () => {
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());
    const { deps, port, baseUrl } = await startRealAppServer({ vncUrl: fakeVnc.baseUrl });

    // Прямой вызов обработчика не выпускает исключение
    const handler = createAntidebotVncUpgradeHandler(deps);
    const fakeSocket = new PassThrough();
    const malformedReq = { url: "//[", headers: { upgrade: "websocket" } } as unknown as IncomingMessage;
    expect(() => handler(malformedReq, fakeSocket, Buffer.alloc(0))).not.toThrow();
    expect(fakeSocket.destroyed).toBe(true);

    // Реальный TCP Upgrade с GET //[ получает 400 Bad Request, сокет закрывается, сервер жив
    const res = await sendRawUpgrade(port, "//[");
    expect(res.statusLine).toContain("400");
    expect(res.closed).toBe(true);

    const alive = await fetch(`${baseUrl}/api/health`);
    expect(alive.status).toBe(200);
  });

  it("Upgrade на не-VNC путь (/) отвечает 404 и закрывает сокет; таймаут VNC handshake рвёт сокет с 504", async () => {
    // 1. Не-VNC путь получает 404 и сокет закрывается (нет утечки сокетов)
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());
    const { port } = await startRealAppServer({ vncUrl: fakeVnc.baseUrl });
    const nonVnc = await sendRawUpgrade(port, "/");
    expect(nonVnc.statusLine).toContain("404");
    expect(nonVnc.closed).toBe(true);

    // 2. Подвисающий upstream VNC — рукопожатие обрывается по таймауту с 504
    const hangingSockets = new Set<import("node:stream").Duplex>();
    const hangingUpstream = http.createServer();
    hangingUpstream.on("upgrade", (_req, sock) => {
      // намеренно не отвечаем, но отслеживаем сокет для чистой остановки тестового сервера
      hangingSockets.add(sock);
      sock.once("close", () => hangingSockets.delete(sock));
    });
    await new Promise<void>((resolve) => hangingUpstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const sock of hangingSockets) sock.destroy();
      hangingSockets.clear();
      hangingUpstream.closeAllConnections?.();
      await new Promise<void>((resolve) => hangingUpstream.close(() => resolve()));
    });
    const hangPort = (hangingUpstream.address() as AddressInfo).port;
    const { db, wsBaseUrl } = await startRealAppServer({
      vncUrl: `http://127.0.0.1:${hangPort}`,
      upgradeOptions: { handshakeTimeoutMs: 120 },
    });
    const admin = await loginAs(db, { role: "admin" });

    const timedOut = await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, admin.headers);
    expect(timedOut.unexpectedStatus).toBe(504);
  });

  it("открытый VNC WebSocket рвётся при выходе (signed-out), смене пароля (exceptSession), блокировке, удалении сессии и истечении срока админа", async () => {
    const fakeVnc = await startFakeVncServer();
    cleanups.push(() => fakeVnc.close());
    const clock = createManualClock(new Date("2026-11-15T12:00:00Z"));
    const { db, deps, baseUrl, wsBaseUrl } = await startRealAppServer({
      vncUrl: fakeVnc.baseUrl,
      clock,
      upgradeOptions: { sessionRecheckMs: 60 },
    });

    const waitClosed = (ws: WebSocket) =>
      new Promise<void>((resolve, reject) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        const t = setTimeout(() => reject(new Error("WS не закрылся вовремя")), 2000);
        ws.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });

    // 1. Выход из одной сессии (onlySession) закрывает её WS, не трогая вторую сессию того же админа
    const boss = await loginAs(db, { role: "admin", email: "vnc-boss@test.local" });
    const secondLogin = await loginAs(db, { role: "admin", email: "vnc-boss-2@test.local" });
    // Вторая сессия того же boss через createSession
    const { createSession, SESSION_COOKIE } = await import("@server/access/sessions");
    const token2 = await createSession(db, boss.user.id, clock.now());
    const headers2 = { cookie: `${SESSION_COOKIE}=${token2}` };

    const ws1 = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, boss.headers)).ws!;
    const ws2 = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, headers2)).ws!;

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: boss.headers });
    expect(logoutRes.status).toBe(200);
    await waitClosed(ws1);
    expect(ws2.readyState).toBe(WebSocket.OPEN);

    // 2. Событие signed-out с exceptSession оставляет совпадающую сессию и закрывает чужую
    const token3 = await createSession(db, boss.user.id, clock.now());
    const headers3 = { cookie: `${SESSION_COOKIE}=${token3}` };
    const ws3 = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, headers3)).ws!;
    const { findSession } = await import("@server/access/sessions");
    const sess2 = (await findSession(db, token2, clock.now()))!;
    deps.bus.publish(boss.user.id, { type: "signed-out", data: { exceptSession: sess2.id } });
    await waitClosed(ws3);
    expect(ws2.readyState).toBe(WebSocket.OPEN);

    // 3. Блокировка админа вторым админом немедленно рвёт оставшийся открытый WS
    const blockRes = await fetch(`${baseUrl}/api/admin/users/${boss.user.id}`, {
      method: "PATCH",
      headers: { ...secondLogin.headers, "content-type": "application/json" },
      body: JSON.stringify({ access: "blocked" }),
    });
    expect(blockRes.status).toBe(200);
    await waitClosed(ws2);

    // 4. Периодическая перепроверка рвёт WS при прямом удалении сессии из БД (без события в шине)
    const wsDirect = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, secondLogin.headers)).ws!;
    await db.delete(sessions).where(eq(sessions.userId, secondLogin.user.id));
    await waitClosed(wsDirect);

    // 5. Периодическая перепроверка рвёт WS при истечении accessUntil
    const expiringAdmin = await loginAs(db, {
      role: "admin",
      email: "vnc-expiring@test.local",
      accessUntil: new Date(clock.now().getTime() + 60_000),
    });
    const wsExp = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, expiringAdmin.headers)).ws!;
    clock.advance(120_000);
    await waitClosed(wsExp);

    // 6. Периодическая перепроверка рвёт WS при снятии роли admin в БД
    const demotedAdmin = await loginAs(db, { role: "admin", email: "vnc-demoted@test.local" });
    const wsDemoted = (await connectWs(`${wsBaseUrl}/api/admin/antidebot/vnc/websockify`, demotedAdmin.headers)).ws!;
    await db.update(users).set({ role: "user" }).where(eq(users.id, demotedAdmin.user.id));
    await waitClosed(wsDemoted);
  });
});
