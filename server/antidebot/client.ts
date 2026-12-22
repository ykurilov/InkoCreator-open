import { readBoundedBody, TransientFetchError } from "../providers/patience.ts";
import { extractProxySecrets, sanitizeSecretText } from "./proxy-format.ts";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_CONTROL_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 256 * 1024;

export type AntidebotMcpStatus = "disconnected" | "pending" | "connected" | "error" | "quarantined";
export type AntidebotProfile = { id: string; name?: string; running?: boolean; status?: string; proxy_status?: string | null; proxy_exit_ip?: string | null };
export type AntidebotProxyCheckResult = { status: string; exit_ip?: string | null; country?: string | null; error?: string | null };
export type AntidebotMcpConnectResult = {
  status: string;
  profile_id: string;
  mcp_url: string;
  authorize_url?: string | null;
  redirect_uri?: string | null;
  expires_at?: string | null;
  opened_in_browser?: boolean;
};
export type AntidebotMcpStatusResult = {
  profile_id: string;
  status: AntidebotMcpStatus;
  mcp_url?: string | null;
  access_token_expires_at?: string | number | null;
  has_refresh_token?: boolean;
  has_gateway_token?: boolean;
  proxy_status?: string | null;
  proxy_exit_ip?: string | null;
  last_error?: string | null;
  pending_expires_at?: string | null;
};
export type AntidebotMcpRotateTokenResult = { profile_id: string; gateway_token: string };
export type AntidebotMcpDisconnectResult = { profile_id: string; disconnected: boolean };

export class AntidebotError extends Error {
  constructor(message: string, readonly options: { status?: number; isNetworkError?: boolean } = {}) {
    super(message);
    this.name = "AntidebotError";
  }
  get status(): number | undefined { return this.options.status; }
  get isNetworkError(): boolean { return Boolean(this.options.isNetworkError); }
}

export type AntidebotClientOptions = {
  baseUrl: string;
  apiToken?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
};

const PROXY_OK_STATUSES = new Set(["ok", "working", "valid", "healthy", "connected"]);
export const isProxyCheckOk = (result: AntidebotProxyCheckResult): boolean => PROXY_OK_STATUSES.has((result.status ?? "").toLowerCase());

export function extractAntidebotBaseUrl(mcpUrl: string | null | undefined): string | null {
  const match = mcpUrl?.match(/^(https?:\/\/.+?)\/api\/profiles\/[^/]+\/mcp\/?$/i);
  return match ? match[1]!.replace(/\/+$/, "") : null;
}

function extractErrorDetail(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const rec = body as Record<string, unknown>;
  for (const key of ["detail", "message", "error"]) {
    if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
  }
  return null;
}

export function createAntidebotClient(options: AntidebotClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const profilePath = (id: string, suffix = "") => `/api/profiles/${encodeURIComponent(id)}${suffix}`;

  async function requestJson<T>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; extraHeaders?: Record<string, string>; redact?: string[]; signal?: AbortSignal } = {},
  ): Promise<T> {
    const authToken = opts.token ?? options.apiToken;
    if (!authToken) throw new AntidebotError("Не задан мастер-токен Antidebot");
    const url = /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
    const secrets = [options.apiToken, opts.token, ...(opts.redact ?? [])];
    const timeout = AbortSignal.timeout(timeoutMs);
    const caller = opts.signal ?? options.signal;
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;

    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers: { Authorization: `Bearer ${authToken}`, ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}), ...opts.extraHeaders },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
        redirect: "error",
      });
    } catch (error) {
      const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), secrets);
      throw new AntidebotError(`Antidebot недоступен${safe ? `: ${safe}` : ""}`, { isNetworkError: true });
    }

    const formatErr = (err: unknown) => sanitizeSecretText(err instanceof Error ? err.message : String(err), secrets) ?? "";
    if (!response.ok) {
      const text = await readBoundedBody(response, MAX_ERROR_BODY_BYTES, "ответ Antidebot", formatErr)
        .then((b) => b.toString("utf8"))
        .catch(() => "");
      let parsed: unknown = null;
      if (text.trim()) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
      const safeDetail = sanitizeSecretText(extractErrorDetail(parsed) ?? (text.trim().slice(0, 300) || null), secrets);
      throw new AntidebotError(`Antidebot ответил ${response.status}${safeDetail ? `: ${safeDetail}` : ""}`, { status: response.status });
    }
    let text: string;
    try {
      text = (await readBoundedBody(response, MAX_CONTROL_BYTES, "ответ Antidebot", formatErr)).toString("utf8");
    } catch (error) {
      const safe = formatErr(error);
      if (error instanceof TransientFetchError) throw new AntidebotError(`Antidebot недоступен${safe ? `: ${safe}` : ""}`, { isNetworkError: true });
      throw new AntidebotError(`Некорректный ответ Antidebot${safe ? `: ${safe}` : ""}`);
    }
    let parsed: unknown = null;
    if (text.trim()) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
    return parsed as T;
  }

  return {
    mcpEndpointUrl: (profileId: string) => `${baseUrl}${profilePath(profileId, "/mcp")}`,
    createProfile: (input: { id?: string; name: string; proxy: string; platform_os?: "linux"; keep_open?: boolean }) =>
      requestJson<AntidebotProfile>("POST", "/api/profiles", {
        body: { ...(input.id ? { id: input.id } : {}), name: input.name, proxy: input.proxy, platform_os: input.platform_os ?? "linux", keep_open: input.keep_open ?? false },
        redact: extractProxySecrets(input.proxy),
      }),
    getProfile: (id: string) => requestJson<AntidebotProfile>("GET", profilePath(id)),
    deleteProfile: (id: string) => requestJson<unknown>("DELETE", profilePath(id)),
    checkProxy: (id: string) => requestJson<AntidebotProxyCheckResult>("POST", profilePath(id, "/check-proxy")),
    startProfile: (id: string, input: { headless?: boolean; sync_geoip?: boolean; open_url?: string | null } = {}) =>
      requestJson<unknown>("POST", profilePath(id, "/start"), {
        body: { headless: input.headless ?? false, sync_geoip: input.sync_geoip ?? true, ...(input.open_url !== undefined ? { open_url: input.open_url } : {}) },
      }),
    stopProfile: (id: string) => requestJson<unknown>("POST", profilePath(id, "/stop")),
    openUrl: (id: string, input: { url: string; new_tab?: boolean }) =>
      requestJson<unknown>("POST", profilePath(id, "/open-url"), { body: { url: input.url, new_tab: input.new_tab ?? true } }),
    mcpConnect: (id: string, input: { mcp_url: string; open_in_browser?: boolean; client_id?: string }) =>
      requestJson<AntidebotMcpConnectResult>("POST", profilePath(id, "/mcp/connect"), {
        body: { mcp_url: input.mcp_url, open_in_browser: input.open_in_browser ?? true, ...(input.client_id ? { client_id: input.client_id } : {}) },
      }),
    mcpStatus: (id: string, gatewayToken?: string) =>
      requestJson<AntidebotMcpStatusResult>("GET", profilePath(id, "/mcp/status"), gatewayToken ? { token: gatewayToken } : {}),
    mcpRotateToken: (id: string) => requestJson<AntidebotMcpRotateTokenResult>("POST", profilePath(id, "/mcp/token/rotate")),
    mcpDisconnect: (id: string) => requestJson<AntidebotMcpDisconnectResult>("DELETE", profilePath(id, "/mcp/disconnect")),
    mcpPing: (profileIdOrUrl: string, gatewayToken: string) =>
      requestJson<unknown>("POST", /^https?:\/\//.test(profileIdOrUrl) ? profileIdOrUrl : profilePath(profileIdOrUrl, "/mcp"), {
        token: gatewayToken,
        extraHeaders: { Accept: "application/json, text/event-stream" },
        body: { jsonrpc: "2.0", id: 1, method: "ping" },
      }),
  };
}

export type AntidebotClient = ReturnType<typeof createAntidebotClient>;
