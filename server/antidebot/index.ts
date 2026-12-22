import type { AppDeps } from "../deps.ts";
import { createMcpKeepalive, type McpKeepalive } from "./keepalive.ts";

export {
  AntidebotError, createAntidebotClient, extractAntidebotBaseUrl, isProxyCheckOk,
  type AntidebotClient, type AntidebotMcpConnectResult, type AntidebotMcpDisconnectResult,
  type AntidebotMcpRotateTokenResult, type AntidebotMcpStatus, type AntidebotMcpStatusResult,
  type AntidebotProfile, type AntidebotProxyCheckResult,
} from "./client.ts";
export {
  computeJitteredIntervalMs, createMcpKeepalive, hasRunningKeySetWorks,
  KEEPALIVE_FIRST_DELAY_MS, KEEPALIVE_INTERVAL_MS, KEEPALIVE_JITTER_RATIO,
  KEEPALIVE_PING_GAP_MAX_MS, KEEPALIVE_PING_GAP_MIN_MS, KEEPALIVE_REFRESH_MARGIN_MS,
  parseExpiresAtMs, runMcpKeepalivePass,
  type KeepaliveOptions, type KeepalivePassOptions, type KeepaliveSleep, type McpKeepalive,
} from "./keepalive.ts";
export { extractProxySecrets, parseProxyInput, ProxyFormatError, sanitizeSecretText, type ProxyProtocol } from "./proxy-format.ts";

let keepalive: McpKeepalive | null = null;

export function startKeepalive(deps: Pick<AppDeps, "config" | "db" | "clock">): void {
  if (keepalive) return;
  keepalive = createMcpKeepalive(deps);
  keepalive.start();
}

export async function stopKeepalive(): Promise<void> {
  const stopping = keepalive;
  keepalive = null;
  await stopping?.stop();
}
