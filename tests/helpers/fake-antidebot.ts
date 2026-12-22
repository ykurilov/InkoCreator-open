import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";

export type FakeAntidebotProfile = {
  id: string;
  name: string;
  proxy: string;
  platform_os: string;
  keep_open: boolean;
  running: boolean;
  openedUrls: string[];
  proxyStatus: string;
  proxyExitIp: string | null;
  proxyCountry: string | null;
  mcpStatus: "disconnected" | "pending" | "connected" | "error" | "quarantined";
  mcpUrl: string | null;
  accessTokenExpiresAt: string | number | null;
  hasRefreshToken: boolean;
  gatewayToken: string | null;
  lastError: string | null;
  pendingExpiresAt: string | null;
};

export type FakeAntidebotRequestLog = {
  method: string;
  path: string;
  authorization?: string;
  body?: unknown;
};

export type FakeAntidebotOptions = {
  masterToken?: string;
  /** Если задано — check-proxy решает сам, какой результат вернуть для профиля. */
  checkProxyHandler?: (profile: FakeAntidebotProfile) => {
    httpStatus?: number;
    status: string;
    exit_ip?: string | null;
    country?: string | null;
    error?: string | null;
  };
  /** Если задано — обработчик POST /api/profiles/:id/mcp (JSON-RPC). */
  mcpHandler?: (
    profile: FakeAntidebotProfile,
    body: unknown,
    ctx?: { sessionId: string | null; headers: IncomingMessage["headers"] },
  ) =>
    | { httpStatus?: number; headers?: Record<string, string>; body: unknown }
    | Promise<{ httpStatus?: number; headers?: Record<string, string>; body: unknown }>;
  /** Если задано — обработчик POST /api/profiles/:id/mcp/fetch-media. */
  fetchMediaHandler?: (
    profile: FakeAntidebotProfile,
    body: unknown,
  ) =>
    | { httpStatus?: number; contentType?: string; body: Buffer | string }
    | Promise<{ httpStatus?: number; contentType?: string; body: Buffer | string }>;
  /** Если задано — обработчик POST /api/profiles/:id/mcp/upload-media (сырые байты + X-Target-Url + Content-Type). */
  uploadMediaHandler?: (
    profile: FakeAntidebotProfile,
    input: {
      targetUrl: string;
      contentType: string;
      contentLength: number | null;
      method: string;
      useOauth: boolean;
      body: Buffer;
      headers: IncomingMessage["headers"];
    },
  ) =>
    | { httpStatus?: number; body: unknown }
    | Promise<{ httpStatus?: number; body: unknown }>;
  /** Хук на POST /api/profiles/:id/mcp/token/rotate (например, задержка для проверки сериализации). */
  onRotateToken?: (profile: FakeAntidebotProfile) => Promise<void> | void;
  /** Хук на DELETE /api/profiles/:id/mcp/disconnect (например, проверить состояние БД в момент вызова). */
  onDisconnect?: (profile: FakeAntidebotProfile) => Promise<void> | void;
  /** Если задано — обработчик POST /api/profiles/:id/mcp/connect (например, 409 callback_port_in_use). */
  mcpConnectHandler?: (
    profile: FakeAntidebotProfile,
    body: unknown,
  ) => { httpStatus: number; body: unknown } | null | undefined;
};

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

function parseJsonBuffer(raw: Buffer): unknown {
  if (raw.length === 0) return undefined;
  const text = raw.toString("utf8").trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

function isBlockedSsrfHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower === "169.254.169.254" ||
    lower.startsWith("10.") ||
    lower.startsWith("192.168.")
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function startFakeAntidebotServer(options: FakeAntidebotOptions = {}) {
  const masterToken = options.masterToken ?? "test-antidebot-master-token";
  const profiles = new Map<string, FakeAntidebotProfile>();
  const requests: FakeAntidebotRequestLog[] = [];
  let seq = 0;
  let tokenSeq = 0;

  let checkProxyHandler = options.checkProxyHandler;
  let mcpHandler = options.mcpHandler;
  let fetchMediaHandler = options.fetchMediaHandler;
  let uploadMediaHandler = options.uploadMediaHandler;
  let onRotateToken = options.onRotateToken;
  let onDisconnect = options.onDisconnect;
  let mcpConnectHandler = options.mcpConnectHandler;

  const isMaster = (auth: string | undefined) => auth === `Bearer ${masterToken}`;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const auth = req.headers.authorization;
    const isBinaryUpload = method === "POST" && /^\/api\/profiles\/[^/]+\/mcp\/upload-media$/.test(url.pathname);
    const rawBody = method === "GET" || method === "DELETE" ? Buffer.alloc(0) : await readRawBody(req);
    const body = isBinaryUpload
      ? rawBody
      : method === "GET" || method === "DELETE"
        ? undefined
        : (() => {
            try {
              return parseJsonBuffer(rawBody);
            } catch {
              return undefined;
            }
          })();
    requests.push({ method, path: url.pathname + url.search, authorization: auth, body });

    // POST /api/profiles
    if (method === "POST" && url.pathname === "/api/profiles") {
      if (!isMaster(auth)) return sendJson(res, 401, { detail: "unauthorized" });
      const data = (body ?? {}) as Record<string, unknown>;
      const id = typeof data.id === "string" && data.id ? data.id : `prof_${++seq}`;
      const profile: FakeAntidebotProfile = {
        id,
        name: String(data.name ?? id),
        proxy: String(data.proxy ?? ""),
        platform_os: String(data.platform_os ?? "linux"),
        keep_open: Boolean(data.keep_open ?? false),
        running: false,
        openedUrls: [],
        proxyStatus: "unknown",
        proxyExitIp: null,
        proxyCountry: null,
        mcpStatus: "disconnected",
        mcpUrl: null,
        accessTokenExpiresAt: null,
        hasRefreshToken: false,
        gatewayToken: null,
        lastError: null,
        pendingExpiresAt: null,
      };
      profiles.set(id, profile);
      return sendJson(res, 201, { id: profile.id, name: profile.name, status: "stopped" });
    }

    const profileMatch = url.pathname.match(/^\/api\/profiles\/([^/]+)(\/.*)?$/);
    if (!profileMatch) return sendJson(res, 404, { detail: "not_found" });
    const profileId = decodeURIComponent(profileMatch[1]!);
    const sub = profileMatch[2] ?? "";
    const profile = profiles.get(profileId);

    // Endpoints allowing profile gateway_token or master
    if (method === "GET" && sub === "/mcp/status") {
      if (!profile) return sendJson(res, 404, { detail: "profile_not_found" });
      const okAuth = isMaster(auth) || (profile.gatewayToken !== null && auth === `Bearer ${profile.gatewayToken}`);
      if (!okAuth) return sendJson(res, 401, { detail: "unauthorized" });
      return sendJson(res, 200, {
        profile_id: profile.id,
        status: profile.mcpStatus,
        mcp_url: profile.mcpUrl,
        access_token_expires_at: profile.accessTokenExpiresAt,
        has_refresh_token: profile.hasRefreshToken,
        has_gateway_token: profile.gatewayToken !== null,
        proxy_status: profile.proxyStatus,
        proxy_exit_ip: profile.proxyExitIp,
        last_error: profile.lastError,
        pending_expires_at: profile.pendingExpiresAt,
      });
    }

    if (method === "POST" && sub === "/mcp") {
      if (!profile) return sendJson(res, 404, { detail: "profile_not_found" });
      const okAuth = isMaster(auth) || (profile.gatewayToken !== null && auth === `Bearer ${profile.gatewayToken}`);
      if (!okAuth) return sendJson(res, 401, { detail: "unauthorized" });
      if (mcpHandler) {
        const rawSession = req.headers["mcp-session-id"];
        const sessionId = typeof rawSession === "string" ? rawSession : null;
        const result = await mcpHandler(profile, body, { sessionId, headers: req.headers });
        const status = result.httpStatus ?? 200;
        if (result.body === null || result.body === undefined) {
          res.writeHead(status, result.headers ?? {});
          res.end();
          return;
        }
        const headers: Record<string, string> = { "content-type": "application/json", ...result.headers };
        res.writeHead(status, headers);
        res.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
        return;
      }
      if (profile.mcpStatus !== "connected") {
        return sendJson(res, 502, { error: "mcp_not_connected", detail: profile.lastError ?? "not connected" });
      }
      // Single-flight refresh simulation: bump expires_at + 1 hour on ping
      profile.accessTokenExpiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const rpc = (body ?? {}) as { id?: unknown };
      return sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id ?? 1, result: {} });
    }

    if (method === "POST" && sub === "/mcp/fetch-media") {
      if (!profile) return sendJson(res, 404, { detail: "profile_not_found" });
      const okAuth = isMaster(auth) || (profile.gatewayToken !== null && auth === `Bearer ${profile.gatewayToken}`);
      if (!okAuth) return sendJson(res, 401, { detail: "unauthorized" });
      if (fetchMediaHandler) {
        const result = await fetchMediaHandler(profile, body);
        const buf = Buffer.isBuffer(result.body) ? result.body : Buffer.from(result.body);
        res.writeHead(result.httpStatus ?? 200, {
          "content-type": result.contentType ?? "application/octet-stream",
          "content-length": String(buf.length),
        });
        res.end(buf);
        return;
      }
      return sendJson(res, 404, { detail: "fetch_media_not_mocked" });
    }

    if (method === "POST" && sub === "/mcp/upload-media") {
      if (!profile) return sendJson(res, 404, { detail: "profile_not_found" });
      const okAuth = isMaster(auth) || (profile.gatewayToken !== null && auth === `Bearer ${profile.gatewayToken}`);
      if (!okAuth) return sendJson(res, 401, { detail: "unauthorized" });
      if (profile.mcpStatus === "quarantined") {
        return sendJson(res, 409, { error: "proxy_quarantined", detail: profile.lastError ?? "proxy is quarantined" });
      }
      if (profile.mcpStatus !== "connected") {
        return sendJson(res, 409, { error: "mcp_not_connected", detail: profile.lastError ?? "not connected" });
      }

      const rawTarget = req.headers["x-target-url"];
      const targetUrl = typeof rawTarget === "string" ? rawTarget.trim() : (url.searchParams.get("url") ?? "").trim();
      let parsedTarget: URL;
      try {
        parsedTarget = new URL(targetUrl);
      } catch {
        return sendJson(res, 400, { error: "invalid_url", detail: "missing or invalid X-Target-Url" });
      }
      if (parsedTarget.protocol !== "https:") {
        return sendJson(res, 400, { error: "invalid_url", detail: "only https target URLs are allowed" });
      }
      if (isBlockedSsrfHost(parsedTarget.hostname)) {
        return sendJson(res, 400, { error: "ssrf_blocked", detail: "private host blocked" });
      }

      const contentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim() : "";
      if (!contentType) {
        return sendJson(res, 400, { error: "invalid_content_type", detail: "Content-Type header is required" });
      }
      const rawLength = req.headers["content-length"];
      const contentLength = typeof rawLength === "string" && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
      const upstreamMethod = (url.searchParams.get("method") ?? "PUT").toUpperCase();
      const useOauth = url.searchParams.get("use_oauth") === "true";

      if (uploadMediaHandler) {
        const result = await uploadMediaHandler(profile, {
          targetUrl,
          contentType,
          contentLength,
          method: upstreamMethod,
          useOauth,
          body: rawBody,
          headers: req.headers,
        });
        return sendJson(res, result.httpStatus ?? 200, result.body);
      }
      return sendJson(res, 200, {
        ok: true,
        status: 200,
        bytes_uploaded: rawBody.byteLength,
        content_type: contentType,
      });
    }

    // All other profile endpoints require master token
    if (!isMaster(auth)) return sendJson(res, 401, { detail: "unauthorized" });
    if (!profile) return sendJson(res, 404, { detail: "profile_not_found" });

    if (method === "GET" && sub === "") {
      return sendJson(res, 200, {
        id: profile.id,
        name: profile.name,
        running: profile.running,
        status: profile.running ? "running" : "stopped",
        proxy_status: profile.proxyStatus,
        proxy_exit_ip: profile.proxyExitIp,
      });
    }

    if (method === "DELETE" && sub === "") {
      profiles.delete(profileId);
      return sendJson(res, 200, { deleted: true, id: profileId });
    }

    if (method === "POST" && sub === "/check-proxy") {
      if (checkProxyHandler) {
        const result = checkProxyHandler(profile);
        profile.proxyStatus = result.status;
        if (result.exit_ip !== undefined) profile.proxyExitIp = result.exit_ip;
        if (result.country !== undefined) profile.proxyCountry = result.country;
        if (result.error) profile.lastError = result.error;
        return sendJson(res, result.httpStatus ?? 200, {
          status: result.status,
          exit_ip: result.exit_ip ?? null,
          country: result.country ?? null,
          ...(result.error ? { error: result.error } : {}),
        });
      }
      profile.proxyStatus = "ok";
      profile.proxyExitIp = "203.0.113.42";
      profile.proxyCountry = "US";
      return sendJson(res, 200, { status: "ok", exit_ip: profile.proxyExitIp, country: profile.proxyCountry });
    }

    if (method === "POST" && sub === "/start") {
      const data = (body ?? {}) as { open_url?: string | null };
      profile.running = true;
      if (data.open_url) profile.openedUrls.push(data.open_url);
      return sendJson(res, 200, { id: profile.id, running: true });
    }

    if (method === "POST" && sub === "/stop") {
      profile.running = false;
      return sendJson(res, 200, { id: profile.id, running: false });
    }

    if (method === "POST" && sub === "/open-url") {
      const data = (body ?? {}) as { url?: string };
      if (data.url) profile.openedUrls.push(data.url);
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && sub === "/mcp/connect") {
      if (mcpConnectHandler) {
        const custom = mcpConnectHandler(profile, body);
        if (custom) return sendJson(res, custom.httpStatus, custom.body);
      }
      const data = (body ?? {}) as { mcp_url?: string; open_in_browser?: boolean };
      profile.mcpStatus = "pending";
      profile.mcpUrl = data.mcp_url ?? "https://api.elevenlabs.io/v1/mcp";
      profile.pendingExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      profile.lastError = null;
      const authorizeUrl = `https://elevenlabs.io/oauth/authorize?state=${profile.id}`;
      if (data.open_in_browser) profile.openedUrls.push(authorizeUrl);
      return sendJson(res, 200, {
        status: "pending",
        profile_id: profile.id,
        mcp_url: profile.mcpUrl,
        authorize_url: authorizeUrl,
        redirect_uri: "http://127.0.0.1:4555/oauth/callback",
        expires_at: profile.pendingExpiresAt,
        opened_in_browser: Boolean(data.open_in_browser),
      });
    }

    if (method === "POST" && sub === "/mcp/token/rotate") {
      if (onRotateToken) await onRotateToken(profile);
      const token = `adb_mcp_test_token_${++tokenSeq}_${profile.id}`;
      profile.gatewayToken = token;
      return sendJson(res, 200, { profile_id: profile.id, gateway_token: token });
    }

    if (method === "DELETE" && sub === "/mcp/disconnect") {
      if (onDisconnect) await onDisconnect(profile);
      profile.mcpStatus = "disconnected";
      profile.gatewayToken = null;
      profile.hasRefreshToken = false;
      profile.accessTokenExpiresAt = null;
      profile.lastError = null;
      return sendJson(res, 200, { profile_id: profile.id, disconnected: true });
    }

    return sendJson(res, 404, { detail: "unknown_endpoint" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    masterToken,
    profiles,
    requests,
    setCheckProxyHandler(fn: FakeAntidebotOptions["checkProxyHandler"]) {
      checkProxyHandler = fn;
    },
    setMcpHandler(fn: FakeAntidebotOptions["mcpHandler"]) {
      mcpHandler = fn;
    },
    setFetchMediaHandler(fn: FakeAntidebotOptions["fetchMediaHandler"]) {
      fetchMediaHandler = fn;
    },
    setUploadMediaHandler(fn: FakeAntidebotOptions["uploadMediaHandler"]) {
      uploadMediaHandler = fn;
    },
    setOnRotateToken(fn: FakeAntidebotOptions["onRotateToken"]) {
      onRotateToken = fn;
    },
    setOnDisconnect(fn: FakeAntidebotOptions["onDisconnect"]) {
      onDisconnect = fn;
    },
    setMcpConnectHandler(fn: FakeAntidebotOptions["mcpConnectHandler"]) {
      mcpConnectHandler = fn;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

export async function startFakeVncServer(options: { expectedBasicAuth?: string } = {}) {
  const httpRequests: Array<{ method: string; url: string; headers: IncomingMessage["headers"] }> = [];
  const wsConnections: Array<{ url: string; headers: IncomingMessage["headers"]; messages: string[] }> = [];

  const checkBasicAuth = (authHeader: string | undefined) => {
    if (!options.expectedBasicAuth) return true;
    const expected = `Basic ${Buffer.from(options.expectedBasicAuth).toString("base64")}`;
    return authHeader === expected;
  };

  const server = createServer((req, res) => {
    httpRequests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: { ...req.headers } });
    if (!checkBasicAuth(req.headers.authorization)) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("basic auth required");
      return;
    }
    if (req.url?.includes("/redirect-abs")) {
      const addr = server.address() as AddressInfo;
      res.writeHead(302, { location: `http://127.0.0.1:${addr.port}/novnc/vnc.html?from=abs` });
      res.end();
      return;
    }
    if (req.url?.includes("/redirect-rel")) {
      res.writeHead(302, { location: "/novnc/vnc.html?from=rel" });
      res.end();
      return;
    }
    if (req.url?.includes("/redirect-evil")) {
      res.writeHead(302, { location: "https://evil.example/phish" });
      res.end();
      return;
    }
    if (req.url?.includes("/status-204")) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url?.includes("/status-304")) {
      res.writeHead(304, { etag: '"v1"' });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-fake-vnc": "yes" });
    res.end(`<html><body>noVNC mock path=${req.url}</body></html>`);
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!checkBasicAuth(req.headers.authorization)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const record = { url: req.url ?? "/", headers: { ...req.headers }, messages: [] as string[] };
      wsConnections.push(record);
      ws.on("message", (data) => {
        const text = data.toString();
        record.messages.push(text);
        ws.send(`echo:${text}`);
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    httpRequests,
    wsConnections,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
