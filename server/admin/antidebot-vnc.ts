import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { Context } from "hono";
import { accessState } from "../access/accounts.ts";
import { findSession, SESSION_COOKIE } from "../access/sessions.ts";
import type { App, AppDeps } from "../deps.ts";
import { logWarning } from "../error-log/index.ts";
import { HttpError } from "../http/errors.ts";
import { renderAntidebotVncEmbedHtml } from "./antidebot-vnc-embed.ts";

export const ANTIDEBOT_VNC_PREFIX = "/api/admin/antidebot/vnc";
export const ANTIDEBOT_VNC_UI_PATH = `${ANTIDEBOT_VNC_PREFIX}/embed.html`;

const STRIP_REQ = new Set([
  "cookie", "authorization", "host", "connection", "keep-alive", "transfer-encoding",
  "upgrade", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "accept-encoding",
]);
const STRIP_RES = new Set(["set-cookie", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-encoding", "content-length"]);
const WS_FORWARD_HEADERS = ["sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol", "sec-websocket-extensions", "user-agent"] as const;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;
const VNC_HANDSHAKE_TIMEOUT_MS = 15_000;
const VNC_SESSION_RECHECK_MS = 30_000;

function safeCspHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s;,'"\\/@]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.host || null;
  } catch {
    return null;
  }
}

function buildEmbedCsp(c: Context, reqUrl: URL, config: AppDeps["config"]): string {
  const hosts = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const h = safeCspHost(raw);
    if (h) hosts.add(h);
  };
  add(c.req.header("host") ?? reqUrl.host);
  if (config.trustProxy) add(c.req.header("x-forwarded-host")?.split(",")[0]);
  if (config.publicBaseUrl) {
    try { add(new URL(config.publicBaseUrl).host); } catch { /* ignore */ }
  }
  const connectSrc = hosts.size > 0
    ? [...hosts].flatMap((h) => [`ws://${h}`, `wss://${h}`]).join(" ")
    : "'self'";
  return `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src ${connectSrc}; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;
}

export type VncUpgradeOptions = { handshakeTimeoutMs?: number; sessionRecheckMs?: number };

const activeVncSockets = new Set<Duplex>();
const activeVncCleanups = new Set<() => void>();

export function closeAllVncSockets(): void {
  for (const cleanup of [...activeVncCleanups]) cleanup();
  activeVncCleanups.clear();
  for (const s of [...activeVncSockets]) if (!s.destroyed) s.destroy();
  activeVncSockets.clear();
}

const trackVncSocket = (s: Duplex) => { activeVncSockets.add(s); s.once("close", () => activeVncSockets.delete(s)); };
const basicAuthHeader = (auth: string | undefined) => (auth ? `Basic ${Buffer.from(auth, "utf8").toString("base64")}` : undefined);
const badVncPath = () => new HttpError(400, "invalid", "Некорректный путь VNC");

export function buildTargetUrl(vncUrl: string, pathname: string, search: string): URL {
  const base = new URL(vncUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  let decoded = pathname.slice(ANTIDEBOT_VNC_PREFIX.length);
  if (decoded.includes("\\") || decoded.includes("\0")) throw badVncPath();
  for (let pass = 0; pass < 2; pass++) {
    let next: string;
    try { next = decodeURIComponent(decoded); } catch { throw badVncPath(); }
    if (next.includes("\\") || next.includes("\0") || next.split("/").some((s) => s === "..")) throw badVncPath();
    if (next === decoded) break;
    decoded = next;
  }
  const tail = decoded ? (decoded.startsWith("/") ? decoded : `/${decoded}`) : "/";
  if (tail.startsWith("//")) throw badVncPath();
  let target: URL;
  try { target = new URL(`${base.origin}${basePath}${tail}${search}`); } catch { throw badVncPath(); }
  const inside = target.origin === base.origin && (basePath === "" ? target.pathname.startsWith("/") : target.pathname === basePath || target.pathname.startsWith(`${basePath}/`));
  if (!inside) throw badVncPath();
  return target;
}

export function rewriteVncLocation(location: string, vncUrl: string): string | null {
  const trimmed = location.trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) return null;
  const base = new URL(vncUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  const stripBase = (p: string) => {
    const rest = p.slice(basePath.length) || "/";
    return rest.startsWith("/") ? rest : `/${rest}`;
  };
  const insideBase = (pathname: string) =>
    basePath === "" ? pathname.startsWith("/") : pathname === basePath || pathname.startsWith(`${basePath}/`);

  if (trimmed.startsWith("//")) return null;

  if (trimmed.startsWith("/")) {
    let parsed: URL;
    try { parsed = new URL(trimmed, base.origin); } catch { return null; }
    if (parsed.origin !== base.origin) return null;
    if (parsed.pathname === ANTIDEBOT_VNC_PREFIX || parsed.pathname.startsWith(`${ANTIDEBOT_VNC_PREFIX}/`)) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    if (basePath) {
      if (!insideBase(parsed.pathname)) return null;
      return `${ANTIDEBOT_VNC_PREFIX}${stripBase(parsed.pathname)}${parsed.search}${parsed.hash}`;
    }
    return `${ANTIDEBOT_VNC_PREFIX}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { return null; }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== base.origin) return null;
    if (!insideBase(parsed.pathname)) return null;
    return `${ANTIDEBOT_VNC_PREFIX}${basePath ? stripBase(parsed.pathname) : parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  let parsed: URL;
  try { parsed = new URL(trimmed, `${base.origin}${basePath}/`); } catch { return null; }
  if (parsed.origin !== base.origin || !insideBase(parsed.pathname)) return null;
  return `${ANTIDEBOT_VNC_PREFIX}${basePath ? stripBase(parsed.pathname) : parsed.pathname}${parsed.search}${parsed.hash}`;
}

function parseSessionCookieFromHeader(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const raw = part.slice(eq + 1).trim();
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* raw */ }
    return SESSION_TOKEN_RE.test(decoded) ? decoded : null;
  }
  return null;
}

function isOriginAllowed(req: IncomingMessage, publicBaseUrl: string | undefined, trustProxy: boolean): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let originHost: string | null = null;
  try { originHost = origin === "null" ? null : new URL(origin).host; } catch { originHost = null; }
  if (!originHost) return false;
  const rawFwd = trustProxy ? req.headers["x-forwarded-host"] : undefined;
  const fwd = (Array.isArray(rawFwd) ? rawFwd[0] : rawFwd)?.split(",")[0]?.trim();
  const publicHost = publicBaseUrl ? new URL(publicBaseUrl).host : null;
  return [req.headers.host, fwd, publicHost].filter(Boolean).includes(originHost);
}

function rejectSocket(socket: Duplex, status: number, text: string): void {
  if (!socket.destroyed && socket.writable) socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  if (!socket.destroyed) socket.destroy();
}

export function antidebotVncRoutes(app: App, deps: AppDeps): void {
  const handle = async (c: Context) => {
    const vncUrl = deps.config.antidebot?.vncUrl;
    if (!vncUrl) throw new HttpError(503, "unavailable", "VNC-экран Antidebot не настроен (задайте ANTIDEBOT_VNC_URL)");
    const reqUrl = new URL(c.req.url);
    const isRead = c.req.method === "GET" || c.req.method === "HEAD";
    if (isRead && (reqUrl.pathname === ANTIDEBOT_VNC_PREFIX || reqUrl.pathname === `${ANTIDEBOT_VNC_PREFIX}/`)) {
      return c.redirect(ANTIDEBOT_VNC_UI_PATH, 302);
    }
    if (isRead && reqUrl.pathname === ANTIDEBOT_VNC_UI_PATH) {
      return new Response(c.req.method === "HEAD" ? null : renderAntidebotVncEmbedHtml(`${ANTIDEBOT_VNC_PREFIX}/websockify`), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": buildEmbedCsp(c, reqUrl, deps.config),
        },
      });
    }
    const targetUrl = buildTargetUrl(vncUrl, reqUrl.pathname, reqUrl.search);
    const headers = new Headers();
    c.req.raw.headers.forEach((v, k) => { if (!STRIP_REQ.has(k.toLowerCase())) headers.set(k, v); });
    const auth = basicAuthHeader(deps.config.antidebot?.vncBasicAuth);
    if (auth) headers.set("authorization", auth);
    const body = !isRead ? await c.req.raw.arrayBuffer() : undefined;
    let upstream: Response;
    try {
      upstream = await fetch(targetUrl, {
        method: c.req.method,
        headers,
        body: body && body.byteLength > 0 ? body : undefined,
        redirect: "manual",
        signal: c.req.raw.signal,
      });
    } catch {
      throw new HttpError(502, "unavailable", "VNC-экран Antidebot недоступен");
    }
    const resHeaders = new Headers();
    upstream.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (STRIP_RES.has(lower)) return;
      if (lower === "location") {
        const rewritten = rewriteVncLocation(v, vncUrl);
        if (rewritten) resHeaders.set(k, rewritten);
      } else resHeaders.append(k, v);
    });
    const nullBody = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    if (nullBody) await upstream.body?.cancel().catch(() => {});
    return new Response(nullBody ? null : upstream.body, { status: upstream.status, headers: resHeaders });
  };
  app.all(ANTIDEBOT_VNC_PREFIX, handle);
  app.all(`${ANTIDEBOT_VNC_PREFIX}/*`, handle);
}

export function createAntidebotVncUpgradeHandler(
  deps: Pick<AppDeps, "config" | "db" | "clock" | "bus" | "lifecycle">,
  options: VncUpgradeOptions = {},
) {
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? VNC_HANDSHAKE_TIMEOUT_MS;
  const sessionRecheckMs = options.sessionRecheckMs ?? VNC_SESSION_RECHECK_MS;

  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let settled = false;
    let cleanedUp = false;
    let upstreamReq: http.ClientRequest | null = null;
    let upstreamSocketRef: Duplex | null = null;
    let handshakeTimer: NodeJS.Timeout | null = null;
    let recheckTimer: NodeJS.Timeout | null = null;
    let unsubscribeBus: (() => void) | null = null;

    const cleanupAll = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      settled = true;
      activeVncCleanups.delete(cleanupAll);
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
      if (unsubscribeBus) { unsubscribeBus(); unsubscribeBus = null; }
      if (upstreamReq) {
        if (upstreamReq.socket && !upstreamReq.socket.destroyed) upstreamReq.socket.destroy();
        if (!upstreamReq.destroyed) upstreamReq.destroy();
      }
      if (upstreamSocketRef && !upstreamSocketRef.destroyed) upstreamSocketRef.destroy();
      if (!socket.destroyed) socket.destroy();
    };

    const fail = (status: number, reason: string) => {
      if (!settled) { settled = true; rejectSocket(socket, status, reason); }
      cleanupAll();
    };

    try {
      socket.on("error", cleanupAll);
      const rawUrl = req.url ?? "/";
      const q = rawUrl.indexOf("?");
      const rawPathname = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
      const rawSearch = q >= 0 ? rawUrl.slice(q) : "";
      let reqUrl: URL;
      try { reqUrl = new URL(rawUrl, "http://127.0.0.1"); } catch { fail(400, "Bad Request"); return; }

      const isVnc = (p: string) => p === ANTIDEBOT_VNC_PREFIX || p.startsWith(`${ANTIDEBOT_VNC_PREFIX}/`);
      const matchesRaw = isVnc(rawPathname);
      if (!matchesRaw && !isVnc(reqUrl.pathname)) { fail(404, "Not Found"); return; }

      socket.on("close", () => { if (!settled || upstreamSocketRef || !cleanedUp) cleanupAll(); });
      activeVncCleanups.add(cleanupAll);
      trackVncSocket(socket);
      if (deps.lifecycle?.draining) { fail(503, "Service Unavailable"); return; }

      void (async () => {
        const token = parseSessionCookieFromHeader(req.headers.cookie);
        if (!token) return fail(401, "Unauthorized");
        const now = deps.clock.now();
        const session = await findSession(deps.db, token, now);
        if (socket.destroyed || settled || cleanedUp) return;
        if (!session) return fail(401, "Unauthorized");
        if (accessState(session.user, now) !== "open" || session.user.role !== "admin") return fail(403, "Forbidden");
        if (!isOriginAllowed(req, deps.config.publicBaseUrl, deps.config.trustProxy)) return fail(403, "Forbidden");
        if (deps.lifecycle?.draining || !deps.config.antidebot?.vncUrl) return fail(503, "Service Unavailable");

        let targetUrl: URL;
        try { targetUrl = buildTargetUrl(deps.config.antidebot.vncUrl, matchesRaw ? rawPathname : reqUrl.pathname, rawSearch); } catch { return fail(400, "Bad Request"); }
        if (socket.destroyed || settled || cleanedUp) return;

        unsubscribeBus = deps.bus.subscribe(session.user.id, (ev) => {
          if (ev.type !== "signed-out") return;
          if (ev.data.onlySession !== undefined && session.id !== ev.data.onlySession) return;
          if (ev.data.exceptSession !== undefined && session.id === ev.data.exceptSession) return;
          cleanupAll();
        });

        let rechecking = false;
        recheckTimer = setInterval(() => {
          if (cleanedUp || rechecking) return;
          rechecking = true;
          void (async () => {
            try {
              const checkNow = deps.clock.now();
              const fresh = await findSession(deps.db, token, checkNow);
              if (!cleanedUp && (!fresh || accessState(fresh.user, checkNow) !== "open" || fresh.user.role !== "admin")) cleanupAll();
            } catch (error) {
              logWarning("antidebot.vnc_session_recheck_error", error instanceof Error ? error.message : String(error), { module: "admin/antidebot-vnc" });
            } finally { rechecking = false; }
          })();
        }, sessionRecheckMs);
        recheckTimer.unref();

        const isTls = targetUrl.protocol === "https:" || targetUrl.protocol === "wss:";
        const forwardHeaders: Record<string, string | string[]> = { host: targetUrl.host, connection: "Upgrade", upgrade: req.headers.upgrade ?? "websocket" };
        for (const name of WS_FORWARD_HEADERS) if (req.headers[name] !== undefined) forwardHeaders[name] = req.headers[name]!;
        const auth = basicAuthHeader(deps.config.antidebot?.vncBasicAuth);
        if (auth) forwardHeaders.authorization = auth;

        upstreamReq = (isTls ? https : http).request({
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isTls ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: "GET",
          headers: forwardHeaders,
        });
        handshakeTimer = setTimeout(() => fail(504, "Gateway Timeout"), handshakeTimeoutMs);
        handshakeTimer.unref();

        upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
          if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
          if (settled || cleanedUp || socket.destroyed || deps.lifecycle?.draining) { upstreamSocket.destroy(); return; }
          settled = true;
          upstreamSocketRef = upstreamSocket;
          trackVncSocket(upstreamSocket);

          const lines = ["HTTP/1.1 101 Switching Protocols"];
          for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
            if (upstreamRes.rawHeaders[i]!.toLowerCase() !== "set-cookie") lines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1] ?? ""}`);
          }
          socket.write(`${lines.join("\r\n")}\r\n\r\n`);
          if (upstreamHead.length > 0) socket.write(upstreamHead);
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(socket);
          socket.pipe(upstreamSocket);
          upstreamSocket.on("error", cleanupAll);
          upstreamSocket.on("close", cleanupAll);
        });
        upstreamReq.on("response", (res) => { res.resume(); fail(res.statusCode ?? 502, res.statusMessage ?? "Bad Gateway"); });
        upstreamReq.on("error", () => fail(502, "Bad Gateway"));
        upstreamReq.end();
      })().catch((error) => {
        logWarning("antidebot.vnc_upgrade_error", error instanceof Error ? error.message : String(error), { module: "admin/antidebot-vnc" });
        fail(500, "Internal Server Error");
      });
    } catch (error) {
      logWarning("antidebot.vnc_upgrade_sync_error", error instanceof Error ? error.message : String(error), { module: "admin/antidebot-vnc" });
      fail(500, "Internal Server Error");
    }
  };
}
