// Streamable HTTP JSON-RPC 2.0 клиент для MCP-шлюза Antidebot v0.2.4.
import { sanitizeSecretText } from "../../antidebot/proxy-format.ts";
import { logError } from "../../error-log/index.ts";
import { isTransientStatus, readBoundedBody, TransientFetchError } from "../patience.ts";
import type { FailureCode, FetchedResult, FetchedResultStream } from "../types.ts";

export const ELEVENLABS_MCP_RESULT_HOST =
  /^(?:(?:[a-z0-9-]+\.)*storage\.googleapis\.com|(?:[a-z0-9-]+\.)*elevenlabs\.io|(?:[a-z0-9-]+\.)*elevenlabsusercontent\.com)$/i;
const ELEVENLABS_OAUTH_HOST = /^(?:[a-z0-9-]+\.)*elevenlabs\.io$/i;
const MCP_PROTOCOL_VERSION = "2025-03-26", DEFAULT_TIMEOUT_MS = 60_000, DEFAULT_MEDIA_TIMEOUT_MS = 10 * 60_000, MAX_TOOL_PAGES = 10;
const MAX_JSONRPC_BYTES = 4 * 1024 * 1024, MAX_ERROR_BODY_BYTES = 256 * 1024;
const NEUTRAL_SERVICE_DOWN = "Сервис временно недоступен, кредиты вернулись";

export type McpClientInfo = { name: string; version: string };
export type McpClientConfig = { mcpUrl: string; gatewayToken: string; clientInfo?: McpClientInfo };
export type McpSetupProblemEntry = { code: string; status?: number; gatewayCode?: string; message: string };
export type McpClientOptions = { fetch?: typeof fetch; timeoutMs?: number; mediaTimeoutMs?: number; resultHost?: RegExp; logSetupProblem?: (entry: McpSetupProblemEntry) => void };
export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };
export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri?: string; mimeType?: string; text?: string; blob?: string } }
  | { type: "resource_link"; uri: string; mimeType?: string; name?: string }
  | { type: string; [key: string]: unknown };
export type McpToolCallResult = { content: McpContentBlock[]; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
export type McpGatewayErrorKind =
  | "proxy_quarantined" | "mcp_not_connected" | "proxy_unavailable" | "unauthorized"
  | "oauth_refresh_failed" | "session_expired" | "rpc_error" | "rate_limited" | "http_error" | "network_error";
export type UploadedMediaResult = { status: number; bytesUploaded: number };
export type McpClient = ReturnType<typeof createMcpClient>;

type McpErrorOpts = {
  kind: McpGatewayErrorKind; failureCode: FailureCode; clientMessage?: string;
  status?: number; gatewayCode?: string; retryAfterMs?: number; isSetupProblem?: boolean;
};

export class McpGatewayError extends Error {
  readonly name = "McpGatewayError";
  readonly adminMessage: string;
  readonly kind: McpGatewayErrorKind;
  readonly failureCode: FailureCode;
  readonly clientMessage: string;
  readonly status: number | undefined;
  readonly gatewayCode: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly isSetupProblem: boolean;
  constructor(adminMessage: string, opts: McpErrorOpts) {
    super(adminMessage);
    this.adminMessage = adminMessage; this.kind = opts.kind; this.failureCode = opts.failureCode;
    this.clientMessage = opts.clientMessage ?? NEUTRAL_SERVICE_DOWN;
    this.status = opts.status; this.gatewayCode = opts.gatewayCode; this.retryAfterMs = opts.retryAfterMs;
    this.isSetupProblem = Boolean(opts.isSetupProblem);
  }
}

export function mcpClientInfoFor(oauthClientId?: string): McpClientInfo {
  const trimmed = oauthClientId?.trim();
  if (!trimmed) return { name: "Visual Studio Code", version: "1.99.3" };
  let host: string;
  try { host = new URL(trimmed).hostname.toLowerCase(); } catch { return { name: "mcp-client", version: "1.0.0" }; }
  if (host === "vscode.dev" || host.endsWith(".vscode.dev")) return { name: "Visual Studio Code", version: "1.99.3" };
  if (host === "cursor.com" || host.endsWith(".cursor.com")) return { name: "cursor-vscode", version: "1.0.0" };
  if (host === "claude.ai" || host.endsWith(".claude.ai")) return { name: "claude-code", version: "1.0.0" };
  return { name: "mcp-client", version: "1.0.0" };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const redact = (text: string | null | undefined, token: string) => sanitizeSecretText(text, [token]) ?? "";
const tryJson = (raw: string): unknown => { try { return raw.trim() ? JSON.parse(raw) : null; } catch { return null; } };
const parseRetryAfterMs = (h: string | null) => { const s = h ? Number(h) : NaN; return Number.isFinite(s) && s > 0 ? s * 1000 : undefined; };
const isSessionRpcError = (msg: string) => /session.*(not found|expired|invalid|unknown)|not initialized|mcp-session-id/i.test(msg);

function defaultLogSetupProblem(entry: McpSetupProblemEntry): void {
  logError("elevenlabs_mcp.setup_problem", entry.message, {
    module: "providers/elevenlabs-mcp", provider: "elevenlabs",
    details: { ...(entry.status !== undefined ? { status: entry.status } : {}), ...(entry.gatewayCode ? { gatewayCode: entry.gatewayCode } : {}), code: entry.code },
  });
}

function extractGatewayCodeAndDetail(body: unknown, rawText: string, token: string): { code?: string; detail: string } {
  let code: string | undefined, detail = "";
  if (isRecord(body)) {
    if (typeof body.error === "string" && body.error.trim()) code = body.error.trim();
    else if (typeof body.code === "string" && body.code.trim()) code = body.code.trim();
    else if (isRecord(body.detail)) {
      if (typeof body.detail.code === "string") code = body.detail.code;
      else if (typeof body.detail.error === "string") code = body.detail.error;
      if (typeof body.detail.message === "string") detail = body.detail.message;
    } else if (typeof body.detail === "string" && body.detail.trim()) {
      detail = body.detail.trim();
      if (/^[a-z0-9_]+$/i.test(detail)) code = detail;
    }
    if (!detail && typeof body.detail === "string") detail = body.detail;
    if (!detail && typeof body.message === "string") detail = body.message;
  }
  if (!detail && rawText.trim()) detail = rawText.trim().slice(0, 300);
  return { code, detail: redact(detail, token) };
}

function classifyHttpError(status: number, body: unknown, rawText: string, token: string, hadSession: boolean, retryAfterMs?: number): McpGatewayError {
  const { code, detail } = extractGatewayCodeAndDetail(body, rawText, token);
  const c = (code ?? "").toLowerCase(), d = detail.toLowerCase(), sfx = detail ? ` (${detail})` : "";
  const make = (msg: string, opts: McpErrorOpts) => new McpGatewayError(msg, { status, ...(code ? { gatewayCode: code } : {}), ...opts });

  if (hadSession && status === 404 && c !== "profile_not_found" && !d.includes("profile_not_found")) return make(`MCP-сессия устарела (HTTP 404)${sfx}`, { kind: "session_expired", failureCode: "provider_unavailable" });
  if (status === 409 && (c === "proxy_quarantined" || d.includes("proxy_quarantined"))) return make(`Прокси профиля Antidebot в карантине (409 proxy_quarantined)${sfx}: проверьте или замените ISP-прокси набора.`, { kind: "proxy_quarantined", failureCode: "provider_unavailable", gatewayCode: "proxy_quarantined", isSetupProblem: true });
  if ((status === 409 || status === 502 || status === 404) && (c === "mcp_not_connected" || c === "profile_not_found" || d.includes("mcp_not_connected"))) return make(`MCP-профиль Antidebot не подключён (${status} ${code ?? "mcp_not_connected"})${sfx}: требуется подключение OAuth в админке.`, { kind: "mcp_not_connected", failureCode: "provider_misconfigured", gatewayCode: code ?? "mcp_not_connected", isSetupProblem: true });
  if (status === 503 || c === "proxy_unavailable" || d.includes("proxy_unavailable")) return make(`ISP-прокси профиля Antidebot недоступен (${status} ${code ?? "proxy_unavailable"})${sfx}: проверьте прокси набора.`, { kind: "proxy_unavailable", failureCode: "provider_unavailable", gatewayCode: code ?? "proxy_unavailable", isSetupProblem: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  if (c === "oauth_refresh_failed" || d.includes("oauth_refresh_failed")) return make(`Не удалось обновить OAuth-токен ElevenLabs (${status} oauth_refresh_failed)${sfx}: переподключите MCP-профиль в админке.`, { kind: "oauth_refresh_failed", failureCode: "provider_misconfigured", gatewayCode: "oauth_refresh_failed", isSetupProblem: true });
  if (status === 401 || status === 403) return make(`Токен MCP-шлюза Antidebot не принят (${status} ${code ?? "unauthorized"})${sfx}: перевыпустите токен или переподключите набор.`, { kind: "unauthorized", failureCode: "provider_misconfigured", gatewayCode: code ?? "unauthorized", isSetupProblem: true });
  if (status === 413 || c === "media_too_large") return make(`Файл-референс превышает предел загрузки шлюза (${status} ${code ?? "media_too_large"})${sfx}`, { kind: "http_error", failureCode: "reference_rejected", clientMessage: "Файл-референс слишком большой", gatewayCode: code ?? "media_too_large" });
  if (status === 429) return make(`Ограничение частоты запросов шлюза (${status})${sfx}`, { kind: "rate_limited", failureCode: "provider_unavailable", retryAfterMs: retryAfterMs ?? 5_000 });
  if (status === 502) return make(`Ошибка шлюза Antidebot (${status} ${code ?? "bad_gateway"})${sfx}`, { kind: "http_error", failureCode: "provider_unavailable", isSetupProblem: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  return make(`Ошибка ответа MCP-шлюза (${status})${sfx}`, { kind: "http_error", failureCode: "provider_unavailable" });
}

type JsonRpcMessage = { jsonrpc?: string; id?: number | string | null; result?: unknown; error?: { code?: number; message?: string; data?: unknown }; method?: string };

export function parseSseJsonRpc(sseText: string, expectedId: number | string): JsonRpcMessage | null {
  let dataLines: string[] = [];
  const messages: JsonRpcMessage[] = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim(); dataLines = [];
    if (!payload || payload === "[DONE]") return;
    const parsed = tryJson(payload);
    if (Array.isArray(parsed)) parsed.forEach((x) => { if (isRecord(x)) messages.push(x as JsonRpcMessage); });
    else if (isRecord(parsed)) messages.push(parsed as JsonRpcMessage);
  };
  for (const line of sseText.split(/\r?\n/)) {
    if (line === "") flush();
    else if (line.startsWith("data:")) dataLines.push(line.slice(line.startsWith("data: ") ? 6 : 5));
  }
  flush();
  const exact = messages.find((m) => m.id != null && String(m.id) === String(expectedId));
  if (exact) return exact;
  const responses = messages.filter((m) => "result" in m || "error" in m);
  return responses.length === 1 ? responses[0]! : null;
}

function parseJsonRpcResponse(contentType: string, rawText: string, expectedId: number | string, token: string): JsonRpcMessage {
  const rpcErr = (msg: string) => new McpGatewayError(msg, { kind: "rpc_error", failureCode: "provider_unavailable" });
  if (contentType.toLowerCase().includes("text/event-stream")) {
    const found = parseSseJsonRpc(rawText, expectedId);
    if (!found) throw rpcErr("MCP-шлюз закрыл SSE-поток без финального JSON-RPC ответа");
    return found;
  }
  let parsed: unknown;
  try { parsed = rawText.trim() ? JSON.parse(rawText) : null; } catch { throw rpcErr(`MCP-шлюз вернул невалидный JSON: ${redact(rawText.slice(0, 200), token)}`); }
  if (Array.isArray(parsed)) {
    const match = parsed.find((x) => isRecord(x) && x.id !== undefined && String(x.id) === String(expectedId));
    if (isRecord(match)) return match as JsonRpcMessage;
  }
  if (isRecord(parsed)) return parsed as JsonRpcMessage;
  throw rpcErr("MCP-шлюз вернул пустой или некорректный JSON-RPC ответ");
}

function decodeDataUri(dataUri: string, maxBytes: number): FetchedResult {
  const comma = dataUri.indexOf(",");
  if (comma < 0) throw new Error("скачивание файла: некорректный data URI");
  const contentType = dataUri.slice(5, comma).split(";")[0]?.trim() || null, payload = dataUri.slice(comma + 1);
  if (Math.floor((payload.length * 3) / 4) > maxBytes) throw new Error("скачивание файла: больше предела");
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length > maxBytes) throw new Error("скачивание файла: больше предела");
  return { bytes, contentType };
}

function assertAllowedMediaUrl(url: string, host: RegExp, action = "скачивание файла"): URL {
  let address: URL;
  try { address = new URL(url); } catch { throw new Error(`${action}: адрес не разобрать`); }
  if (address.protocol !== "https:" || address.username || address.password || !host.test(address.hostname)) {
    throw new Error(`${action}: адрес не с адреса поставщика (${address.host})`);
  }
  return address;
}

export function createMcpClient(config: McpClientConfig, options: McpClientOptions = {}) {
  const doFetch = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS, mediaTimeoutMs = options.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
  const resultHost = options.resultHost ?? ELEVENLABS_MCP_RESULT_HOST, logSetupProblem = options.logSetupProblem ?? defaultLogSetupProblem;
  const endpoint = config.mcpUrl.replace(/\/+$/, ""), token = config.gatewayToken;
  let currentSessionId: string | null = null, initialized = false, cachedTools: McpTool[] | null = null, rpcId = 0;

  const resetSession = () => { currentSessionId = null; initialized = false; cachedTools = null; };
  const safeError = (err: unknown) => redact(err instanceof Error ? err.message : String(err), token);
  const readErrorText = (response: Response) =>
    readBoundedBody(response, MAX_ERROR_BODY_BYTES, "ответ MCP-шлюза", safeError).then((b) => b.toString("utf8")).catch(() => "");

  async function readControlText(response: Response, maxBytes: number, label: string): Promise<string> {
    try {
      return (await readBoundedBody(response, maxBytes, label, safeError)).toString("utf8");
    } catch (error) {
      const safe = safeError(error);
      if (error instanceof TransientFetchError) {
        throw new McpGatewayError(`Обрыв ответа MCP-шлюза${safe ? `: ${safe}` : ""}`, { kind: "network_error", failureCode: "provider_unavailable" });
      }
      throw new McpGatewayError(`Некорректный ответ MCP-шлюза${safe ? `: ${safe}` : ""}`, { kind: "rpc_error", failureCode: "provider_unavailable" });
    }
  }

  async function postJsonRpc(payload: Record<string, unknown>, opts: { expectResponse: boolean; allowSessionRetry: boolean }): Promise<{ message: JsonRpcMessage | null; sessionId: string | null }> {
    const hadSession = currentSessionId !== null;
    let response: Response;
    try {
      response = await doFetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(currentSessionId ? { "Mcp-Session-Id": currentSessionId } : {}) },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs), redirect: "error",
      });
    } catch (error) {
      const safe = safeError(error);
      throw new McpGatewayError(`Сбой сети при обращении к MCP-шлюзу${safe ? `: ${safe}` : ""}`, { kind: "network_error", failureCode: "provider_unavailable" });
    }
    const sessionId = response.headers.get("mcp-session-id");
    if (!response.ok) {
      const rawText = await readErrorText(response);
      throw classifyHttpError(response.status, tryJson(rawText), rawText, token, hadSession && opts.allowSessionRetry, parseRetryAfterMs(response.headers.get("retry-after")));
    }
    if (!opts.expectResponse) {
      await response.body?.cancel().catch(() => {});
      return { message: null, sessionId };
    }
    if (response.status === 202) {
      await response.body?.cancel().catch(() => {});
      throw new McpGatewayError("MCP-шлюз вернул 202 вместо JSON-RPC ответа", { kind: "rpc_error", failureCode: "provider_unavailable", status: 202 });
    }
    const rawText = await readControlText(response, MAX_JSONRPC_BYTES, "ответ MCP-шлюза");
    const message = parseJsonRpcResponse(response.headers.get("content-type") ?? "", rawText, payload.id as number | string, token);
    if (message.error) {
      const rpcMsg = redact(message.error.message ?? "JSON-RPC error", token);
      if (hadSession && opts.allowSessionRetry && isSessionRpcError(rpcMsg)) throw new McpGatewayError(`MCP-сессия устарела: ${rpcMsg}`, { kind: "session_expired", failureCode: "provider_unavailable" });
      throw new McpGatewayError(`JSON-RPC ошибка MCP (${message.error.code ?? "unknown"}): ${rpcMsg}`, { kind: "rpc_error", failureCode: "provider_unavailable" });
    }
    return { message, sessionId };
  }

  async function initialize(): Promise<void> {
    resetSession();
    const { sessionId } = await postJsonRpc(
      { jsonrpc: "2.0", id: ++rpcId, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: config.clientInfo ?? mcpClientInfoFor() } },
      { expectResponse: true, allowSessionRetry: false },
    );
    if (sessionId) currentSessionId = sessionId;
    await postJsonRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { expectResponse: false, allowSessionRetry: false });
    initialized = true;
  }

  async function withSessionRetry<T>(work: () => Promise<T>, allowRetry = true): Promise<T> {
    if (!initialized) await initialize();
    try { return await work(); } catch (error) {
      if (error instanceof McpGatewayError && error.kind === "session_expired") {
        resetSession();
        if (allowRetry) {
          await initialize();
          return work();
        }
      }
      throw error;
    }
  }

  async function listTools(forceRefresh = false): Promise<McpTool[]> {
    if (!forceRefresh && initialized && cachedTools !== null) return cachedTools;
    const { collected, complete } = await withSessionRetry(async () => {
      const list: McpTool[] = [];
      let cursor: string | undefined;
      let done = false;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const { message } = await postJsonRpc({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list", params: cursor ? { cursor } : {} }, { expectResponse: true, allowSessionRetry: true });
        if (!isRecord(message?.result) || !Array.isArray(message.result.tools)) {
          throw new McpGatewayError("MCP-шлюз вернул некорректный ответ tools/list", { kind: "rpc_error", failureCode: "provider_unavailable" });
        }
        const res = message.result;
        for (const raw of res.tools as unknown[]) {
          if (isRecord(raw) && typeof raw.name === "string" && raw.name) {
            list.push({ name: raw.name, ...(typeof raw.description === "string" ? { description: raw.description } : {}), ...(isRecord(raw.inputSchema) ? { inputSchema: raw.inputSchema } : {}) });
          }
        }
        if (typeof res.nextCursor === "string" && res.nextCursor) cursor = res.nextCursor; else { done = true; break; }
      }
      return { collected: list, complete: done };
    });
    if (complete && collected.length > 0) cachedTools = collected;
    return collected;
  }

  const callTool = (
    name: string,
    args: Record<string, unknown>,
    callOptions: { allowSessionRetry?: boolean } = {},
  ): Promise<McpToolCallResult> =>
    withSessionRetry(async () => {
      const { message } = await postJsonRpc({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }, { expectResponse: true, allowSessionRetry: true });
      const res = isRecord(message?.result) ? message.result : {};
      return {
        content: Array.isArray(res.content) ? (res.content.filter(isRecord) as McpContentBlock[]) : [],
        ...(isRecord(res.structuredContent) ? { structuredContent: res.structuredContent } : {}),
        ...(typeof res.isError === "boolean" ? { isError: res.isError } : {}),
        ...(isRecord(res._meta) ? { _meta: res._meta } : {}),
      };
    }, callOptions.allowSessionRetry ?? true);

  async function openProxyMedia(url: string, maxBytes: number): Promise<Response> {
    const address = assertAllowedMediaUrl(url, resultHost);
    let response: Response;
    try {
      response = await doFetch(`${endpoint}/fetch-media`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url, use_oauth: ELEVENLABS_OAUTH_HOST.test(address.hostname) }),
        signal: AbortSignal.timeout(mediaTimeoutMs), redirect: "error",
      });
    } catch (error) { throw new TransientFetchError(`скачивание медиа: ${safeError(error) || "сбой сети"}`); }
    if (!response.ok) {
      const rawText = await readErrorText(response);
      const classified = classifyHttpError(response.status, tryJson(rawText), rawText, token, false);
      if (classified.isSetupProblem) {
        logSetupProblem({ code: classified.kind, ...(classified.status !== undefined ? { status: classified.status } : {}), ...(classified.gatewayCode ? { gatewayCode: classified.gatewayCode } : {}), message: classified.adminMessage });
      }
      const msg = `скачивание медиа: HTTP ${response.status}`;
      if (isTransientStatus(response.status)) throw new TransientFetchError(msg);
      throw new Error(msg);
    }
    const declared = Number(response.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => {}); throw new Error("скачивание медиа: больше предела"); }
    return response;
  }

  async function fetchMedia(url: string, maxBytes: number): Promise<FetchedResult> {
    if (url.startsWith("data:")) return decodeDataUri(url, maxBytes);
    const response = await openProxyMedia(url, maxBytes);
    return { bytes: await readBoundedBody(response, maxBytes, "скачивание медиа", safeError), contentType: response.headers.get("content-type") };
  }

  async function fetchMediaStream(url: string, maxBytes: number): Promise<FetchedResultStream> {
    if (url.startsWith("data:")) {
      const { bytes, contentType } = decodeDataUri(url, maxBytes);
      return { stream: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }), contentType, contentLength: bytes.length };
    }
    const response = await openProxyMedia(url, maxBytes);
    if (!response.body) throw new TransientFetchError("скачивание медиа: пустой поток ответа");
    const declared = Number(response.headers.get("content-length") ?? NaN);
    return { stream: response.body as ReadableStream<Uint8Array>, contentType: response.headers.get("content-type"), contentLength: Number.isFinite(declared) && declared >= 0 ? declared : null };
  }

  async function uploadMedia(uploadUrl: string, bytes: Uint8Array, mimeType: string): Promise<UploadedMediaResult> {
    assertAllowedMediaUrl(uploadUrl, resultHost, "загрузка медиа");
    const bodyBytes = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Uint8Array.from(bytes);
    let response: Response;
    try {
      response = await doFetch(`${endpoint}/upload-media`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "X-Target-Url": uploadUrl, "Content-Type": mimeType, "Content-Length": String(bytes.byteLength) },
        body: bodyBytes, signal: AbortSignal.timeout(mediaTimeoutMs), redirect: "error",
      });
    } catch (error) {
      const safe = safeError(error);
      throw new McpGatewayError(`Сбой сети при загрузке медиа через MCP-шлюз${safe ? `: ${safe}` : ""}`, { kind: "network_error", failureCode: "provider_unavailable" });
    }
    if (!response.ok) {
      const rawText = await readErrorText(response);
      throw classifyHttpError(response.status, tryJson(rawText), rawText, token, false, parseRetryAfterMs(response.headers.get("retry-after")));
    }
    const rawText = await readControlText(response, MAX_ERROR_BODY_BYTES, "загрузка медиа"), parsedBody = tryJson(rawText);
    if (isRecord(parsedBody) && parsedBody.ok === false) {
      const { code, detail } = extractGatewayCodeAndDetail(parsedBody, rawText, token);
      throw new McpGatewayError(`Ошибка загрузки медиа через MCP-шлюз (${code ?? "upload_failed"})${detail ? ` (${detail})` : ""}`, { kind: "http_error", failureCode: "provider_unavailable", status: response.status, ...(code ? { gatewayCode: code } : {}) });
    }
    return {
      status: isRecord(parsedBody) && typeof parsedBody.status === "number" ? parsedBody.status : response.status,
      bytesUploaded: isRecord(parsedBody) && typeof parsedBody.bytes_uploaded === "number" ? parsedBody.bytes_uploaded : bytes.byteLength,
    };
  }

  return { initialize, listTools, callTool, fetchMedia, fetchMediaStream, uploadMedia, resetSession, sessionId: () => currentSessionId };
}
