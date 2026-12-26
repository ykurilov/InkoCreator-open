import { and, eq, gt, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { generations, keySets } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logError, logWarning } from "../error-log/index.ts";
import type { JobTimers } from "../generation/index.ts";
import { ACTIVE_STATUSES } from "../generation/state.ts";
import { notifyKeySetUsers } from "../admin/catalog-events.ts";
import { keySetsOf } from "../key-sets/registry.ts";
import { cipherOf, readableKey } from "../key-sets/repo.ts";
import { AntidebotError, createAntidebotClient, extractAntidebotBaseUrl } from "./client.ts";
import { sanitizeSecretText } from "./proxy-format.ts";

export const KEEPALIVE_FIRST_DELAY_MS = 60_000;
export const KEEPALIVE_INTERVAL_MS = 15 * 60_000;
export const KEEPALIVE_REFRESH_MARGIN_MS = 20 * 60_000;
export const KEEPALIVE_PING_GAP_MIN_MS = 3_000;
export const KEEPALIVE_PING_GAP_MAX_MS = 12_000;
export const KEEPALIVE_JITTER_RATIO = 0.2;
export const PENDING_STALE_MS = 15 * 60_000;

const DEGRADED_STATUSES = new Set(["error", "quarantined", "disconnected"]);
const NUMERIC_TIMESTAMP_RE = /^\d+(?:\.\d+)?$/;
const TRANSIENT_ERROR_THRESHOLD = 3;
const defaultTransientStreaks = new Map<string, number>();

const isTransientKeepaliveError = (error: unknown): boolean =>
  error instanceof AntidebotError &&
  (error.isNetworkError || (error.status !== undefined && (error.status >= 500 || error.status === 429 || error.status === 408)));

export type KeepaliveDeps = Pick<AppDeps, "config" | "db" | "clock"> & Partial<Pick<AppDeps, "bus" | "keySets">>;
export type KeepaliveSleep = (ms: number, signal?: AbortSignal) => Promise<void>;
export type KeepalivePassOptions = {
  refreshMarginMs?: number;
  pendingStaleMs?: number;
  pingGapMinMs?: number;
  pingGapMaxMs?: number;
  sleep?: KeepaliveSleep;
  random?: () => number;
  fetch?: typeof fetch;
  shouldStop?: () => boolean;
  signal?: AbortSignal;
  transientStreaks?: Map<string, number>;
};
export type KeepaliveOptions = Omit<KeepalivePassOptions, "shouldStop" | "signal"> & {
  firstDelayMs?: number;
  intervalMs?: number;
  jitterRatio?: number;
  timers?: JobTimers;
};

export function parseExpiresAtMs(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (NUMERIC_TIMESTAMP_RE.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function computeJitteredIntervalMs(intervalMs: number, jitterRatio = KEEPALIVE_JITTER_RATIO, random = Math.random): number {
  const ratio = Number.isFinite(jitterRatio) ? Math.min(1, Math.max(0, jitterRatio)) : 0;
  const r = Math.min(1, Math.max(0, random()));
  return Math.max(1, Math.round(intervalMs * (1 - ratio + r * 2 * ratio)));
}

function computePingGapMs(minMs: number, maxMs: number, random: () => number): number {
  const low = Math.max(0, Math.min(minMs, maxMs));
  const high = Math.max(0, Math.max(minMs, maxMs));
  return high <= 0 ? 0 : Math.round(low + Math.min(1, Math.max(0, random())) * (high - low));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function hasRunningKeySetWorks(db: Pick<Db | Tx, "select">, keySetId: string, now: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: generations.id })
    .from(generations)
    .where(
      and(
        eq(generations.keySetId, keySetId),
        or(
          inArray(generations.status, ACTIVE_STATUSES),
          and(eq(generations.kind, "video"), inArray(generations.status, ["failed", "partial"]), gt(generations.lateWatchUntil, now)),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function cleanupArchivedMcpProfiles(
  deps: Pick<AppDeps, "config" | "db" | "clock">,
  options: { fetch?: typeof fetch; signal?: AbortSignal; isStopped: () => boolean },
): Promise<void> {
  const cfg = deps.config.antidebot;
  if (!cfg || options.isStopped()) return;
  const archived = await deps.db
    .select({ id: keySets.id, name: keySets.name, profileId: keySets.elevenlabsMcpProfileId })
    .from(keySets)
    .where(and(eq(keySets.elevenlabsMode, "mcp"), isNotNull(keySets.archivedAt), isNotNull(keySets.elevenlabsMcpProfileId)));
  if (archived.length === 0) return;

  const client = createAntidebotClient({ baseUrl: cfg.baseUrl, apiToken: cfg.apiToken, fetch: options.fetch, signal: options.signal });
  for (const row of archived) {
    if (options.isStopped() || !row.profileId) break;
    if (await hasRunningKeySetWorks(deps.db, row.id, deps.clock.now())) continue;
    if (options.isStopped()) break;
    await client.mcpDisconnect(row.profileId).catch(() => {});
    try {
      await client.deleteProfile(row.profileId);
    } catch (error) {
      if (options.isStopped()) break;
      if (!(error instanceof AntidebotError && error.status === 404)) {
        const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [cfg.apiToken]);
        logWarning("antidebot.archived_profile_cleanup_failed", `архивный MCP-набор «${row.name}»: не удалось удалить профиль Antidebot${safe ? ` (${safe})` : ""}`, {
          module: "antidebot/keepalive",
          details: { keySetId: row.id },
        });
        continue;
      }
    }
    await deps.db
      .update(keySets)
      .set({
        elevenlabsMcpProfileId: null,
        elevenlabsMcpToken: null,
        elevenlabsMcpUrl: null,
        elevenlabsMcpConnectedAt: null,
        elevenlabsMcpLastStatus: "disconnected",
        elevenlabsMcpLastError: null,
        updatedAt: deps.clock.now(),
      })
      .where(and(eq(keySets.id, row.id), isNotNull(keySets.archivedAt), eq(keySets.elevenlabsMcpProfileId, row.profileId)));
  }
}

async function recoverStalePendingMcp(
  deps: KeepaliveDeps,
  options: { pendingStaleMs: number; fetch?: typeof fetch; signal?: AbortSignal; isStopped: () => boolean },
): Promise<number> {
  if (options.isStopped()) return 0;
  const pendingRows = await deps.db
    .select()
    .from(keySets)
    .where(and(
      eq(keySets.elevenlabsMode, "mcp"),
      eq(keySets.enabled, true),
      isNull(keySets.archivedAt),
      isNotNull(keySets.elevenlabsMcpProfileId),
      eq(keySets.elevenlabsMcpLastStatus, "pending"),
    ));
  if (pendingRows.length === 0) return 0;

  const cipher = cipherOf(deps.config);
  let recovered = 0;

  for (const row of pendingRows) {
    if (options.isStopped()) break;
    const profileId = row.elevenlabsMcpProfileId;
    if (!profileId) continue;

    const now = deps.clock.now();
    const pendingSince = row.elevenlabsMcpCheckedAt ?? row.updatedAt;
    const elapsedMs = now.getTime() - pendingSince.getTime();
    if (elapsedMs < options.pendingStaleMs) continue;

    const snapshotWhere = row.elevenlabsMcpCheckedAt
      ? eq(keySets.elevenlabsMcpCheckedAt, row.elevenlabsMcpCheckedAt)
      : and(isNull(keySets.elevenlabsMcpCheckedAt), eq(keySets.updatedAt, row.updatedAt));

    const storedToken = row.elevenlabsMcpToken;
    if (!storedToken) {
      const cfg = deps.config.antidebot;
      let nextStatus: string | null = null;
      let nextError: string | null = null;
      let nextProxyExitIp: string | null = row.elevenlabsMcpProxyExitIp;

      if (!cfg) {
        nextStatus = "disconnected";
        nextError = "подключение MCP не завершено";
      } else {
        const client = createAntidebotClient({ baseUrl: cfg.baseUrl, apiToken: cfg.apiToken, fetch: options.fetch, signal: options.signal });
        try {
          const statusRes = await client.mcpStatus(profileId);
          if (options.isStopped()) break;
          if (statusRes.status === "pending") {
            const expMs = parseExpiresAtMs(statusRes.pending_expires_at);
            if (expMs !== null ? expMs > now.getTime() : elapsedMs < options.pendingStaleMs * 2) continue;
            nextStatus = "disconnected";
            nextError = "время ожидания подтверждения MCP истекло";
          } else if (statusRes.status === "connected") {
            nextStatus = "error";
            nextError = "Подтверждение в браузере готово — завершите подключение MCP";
            nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
          } else {
            nextStatus = statusRes.status;
            nextError = sanitizeSecretText(statusRes.last_error, [cfg.apiToken]);
            nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
          }
        } catch (error) {
          if (options.isStopped()) break;
          const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [cfg.apiToken]) ?? "ошибка проверки MCP";
          logWarning("antidebot.mcp_stale_pending_check_failed", `MCP-набор «${row.name}»: ${safe}`, {
            module: "antidebot/keepalive",
            details: { keySetId: row.id },
          });
          if (error instanceof AntidebotError && error.status === 404) {
            nextStatus = "disconnected";
            nextError = "профиль Antidebot не найден";
          } else if (elapsedMs >= options.pendingStaleMs * 2) {
            nextStatus = "error";
            nextError = safe;
          } else {
            continue;
          }
        }
      }

      if (!nextStatus) continue;
      const [restored] = await deps.db
        .update(keySets)
        .set({
          elevenlabsMcpLastStatus: nextStatus,
          elevenlabsMcpLastError: nextError,
          elevenlabsMcpProxyExitIp: nextProxyExitIp,
          elevenlabsMcpCheckedAt: now,
          updatedAt: now,
        })
        .where(and(
          eq(keySets.id, row.id),
          eq(keySets.enabled, true),
          eq(keySets.elevenlabsMcpProfileId, profileId),
          isNull(keySets.elevenlabsMcpToken),
          eq(keySets.elevenlabsMcpLastStatus, "pending"),
          snapshotWhere,
          isNull(keySets.archivedAt),
        ))
        .returning({ id: keySets.id });
      if (restored) {
        keySetsOf(deps).invalidate(row.id);
        if (deps.bus) await notifyKeySetUsers({ db: deps.db, bus: deps.bus }, row.id).catch(() => {});
        recovered++;
      }
      continue;
    }

    let nextStatus: string | null = null;
    let nextError: string | null = null;
    let nextProxyExitIp: string | null = row.elevenlabsMcpProxyExitIp;

    const tokenState = readableKey(cipher, row, "elevenlabsMcpToken");
    const hasReadableToken = Boolean(row.elevenlabsMcpUrl && !tokenState.unreadable && tokenState.value);
    const gatewayToken = hasReadableToken ? tokenState.value! : null;
    const baseUrl = extractAntidebotBaseUrl(row.elevenlabsMcpUrl) ?? deps.config.antidebot?.baseUrl;

    let needMasterCheck = !hasReadableToken;

    if (hasReadableToken && baseUrl && gatewayToken) {
      const client = createAntidebotClient({ baseUrl, fetch: options.fetch, signal: options.signal });
      try {
        const statusRes = await client.mcpStatus(profileId, gatewayToken);
        if (options.isStopped()) break;
        if (statusRes.status === "pending") {
          const expMs = parseExpiresAtMs(statusRes.pending_expires_at);
          if (expMs !== null ? expMs > now.getTime() : elapsedMs < options.pendingStaleMs * 2) continue;
          nextStatus = "disconnected";
          nextError = "время ожидания подтверждения MCP истекло";
          nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
        } else {
          nextStatus = statusRes.status;
          nextError = sanitizeSecretText(statusRes.last_error, [gatewayToken]);
          nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
        }
      } catch (error) {
        if (options.isStopped()) break;
        const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [gatewayToken]) ?? "ошибка проверки MCP";
        logWarning("antidebot.mcp_stale_pending_check_failed", `MCP-набор «${row.name}»: ${safe}`, {
          module: "antidebot/keepalive",
          details: { keySetId: row.id },
        });
        if (error instanceof AntidebotError && (error.status === 401 || error.status === 404)) {
          needMasterCheck = true;
        } else if (elapsedMs >= options.pendingStaleMs * 2) {
          nextStatus = "error";
          nextError = safe;
        } else {
          continue;
        }
      }
    } else if (hasReadableToken && !baseUrl) {
      needMasterCheck = true;
    }

    if (needMasterCheck) {
      const cfg = deps.config.antidebot;
      if (!cfg) {
        nextStatus = "error";
        nextError = tokenState.unreadable
          ? "токен MCP ElevenLabs не расшифровывается"
          : !row.elevenlabsMcpUrl
            ? "не задан адрес подключения MCP"
            : "старый токен MCP больше не действует — повторите подключение";
      } else {
        const masterClient = createAntidebotClient({ baseUrl: cfg.baseUrl, apiToken: cfg.apiToken, fetch: options.fetch, signal: options.signal });
        try {
          const statusRes = await masterClient.mcpStatus(profileId);
          if (options.isStopped()) break;
          if (statusRes.status === "pending") {
            const expMs = parseExpiresAtMs(statusRes.pending_expires_at);
            if (expMs !== null ? expMs > now.getTime() : elapsedMs < options.pendingStaleMs * 2) continue;
            nextStatus = "disconnected";
            nextError = "время ожидания подтверждения MCP истекло";
            nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
          } else if (statusRes.status === "connected") {
            // Старый gateway_token в БД уже не действует (401/нечитаем) или не задан адрес MCP, поэтому не переводим в connected
            nextStatus = "error";
            nextError = tokenState.unreadable
              ? "токен MCP ElevenLabs не расшифровывается — восстановите подключение MCP"
              : !row.elevenlabsMcpUrl
                ? "не задан адрес подключения MCP — восстановите подключение MCP"
                : "токен MCP устарел — восстановите подключение MCP";
            nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
          } else {
            nextStatus = statusRes.status;
            nextError = sanitizeSecretText(statusRes.last_error, [cfg.apiToken]);
            nextProxyExitIp = statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp;
          }
        } catch (error) {
          if (options.isStopped()) break;
          const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [cfg.apiToken]) ?? "ошибка проверки MCP";
          logWarning("antidebot.mcp_stale_pending_check_failed", `MCP-набор «${row.name}»: ${safe}`, {
            module: "antidebot/keepalive",
            details: { keySetId: row.id },
          });
          if (error instanceof AntidebotError && error.status === 404) {
            nextStatus = "disconnected";
            nextError = "профиль Antidebot не найден";
          } else if (elapsedMs >= options.pendingStaleMs * 2) {
            nextStatus = "error";
            nextError = safe;
          } else {
            continue;
          }
        }
      }
    }

    if (!nextStatus) continue;
    const [restored] = await deps.db
      .update(keySets)
      .set({
        elevenlabsMcpLastStatus: nextStatus,
        elevenlabsMcpLastError: nextError,
        elevenlabsMcpProxyExitIp: nextProxyExitIp,
        elevenlabsMcpCheckedAt: now,
        updatedAt: now,
      })
      .where(and(
        eq(keySets.id, row.id),
        eq(keySets.enabled, true),
        eq(keySets.elevenlabsMcpProfileId, profileId),
        eq(keySets.elevenlabsMcpToken, storedToken),
        eq(keySets.elevenlabsMcpLastStatus, "pending"),
        snapshotWhere,
        isNull(keySets.archivedAt),
      ))
      .returning({ id: keySets.id });
    if (restored) {
      keySetsOf(deps).invalidate(row.id);
      if (deps.bus) await notifyKeySetUsers({ db: deps.db, bus: deps.bus }, row.id).catch(() => {});
      recovered++;
    }
  }
  return recovered;
}

export async function runMcpKeepalivePass(deps: KeepaliveDeps, options: KeepalivePassOptions = {}): Promise<number> {
  const marginMs = options.refreshMarginMs ?? KEEPALIVE_REFRESH_MARGIN_MS;
  const pendingStaleMs = options.pendingStaleMs ?? PENDING_STALE_MS;
  const pingGapMinMs = options.pingGapMinMs ?? KEEPALIVE_PING_GAP_MIN_MS;
  const pingGapMaxMs = options.pingGapMaxMs ?? KEEPALIVE_PING_GAP_MAX_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const isStopped = () => Boolean(options.shouldStop?.() || options.signal?.aborted);
  const cipher = cipherOf(deps.config);
  const streaks = options.transientStreaks ?? defaultTransientStreaks;

  const notPending = or(isNull(keySets.elevenlabsMcpLastStatus), ne(keySets.elevenlabsMcpLastStatus, "pending"));
  const rows = await deps.db
    .select()
    .from(keySets)
    .where(and(eq(keySets.elevenlabsMode, "mcp"), eq(keySets.enabled, true), isNull(keySets.archivedAt), isNotNull(keySets.elevenlabsMcpToken), isNotNull(keySets.elevenlabsMcpProfileId), notPending));

  const activeIds = new Set(rows.map((r) => r.id));
  for (const id of streaks.keys()) if (!activeIds.has(id)) streaks.delete(id);

  let checked = 0;
  let pingsSent = 0;

  for (const row of rows) {
    if (isStopped()) break;
    const profileId = row.elevenlabsMcpProfileId;
    const storedToken = row.elevenlabsMcpToken;
    if (!profileId || !storedToken) continue;

    const rowWhere = and(eq(keySets.id, row.id), eq(keySets.elevenlabsMcpProfileId, profileId), eq(keySets.elevenlabsMcpToken, storedToken), isNull(keySets.archivedAt), notPending);
    const tokenState = readableKey(cipher, row, "elevenlabsMcpToken");
    const now = deps.clock.now();

    if (tokenState.unreadable || !tokenState.value) {
      const msg = "токен MCP ElevenLabs не расшифровывается";
      await deps.db.update(keySets).set({ elevenlabsMcpLastStatus: "error", elevenlabsMcpLastError: msg, elevenlabsMcpCheckedAt: now }).where(rowWhere);
      if (row.elevenlabsMcpLastStatus !== "error") {
        logWarning("antidebot.mcp_keepalive_unreadable", `набор «${row.name}»: ${msg}`, { module: "antidebot/keepalive", details: { keySetId: row.id } });
      }
      checked++;
      continue;
    }

    const baseUrl = extractAntidebotBaseUrl(row.elevenlabsMcpUrl) ?? deps.config.antidebot?.baseUrl;
    if (!baseUrl) continue;
    const gatewayToken = tokenState.value;
    const client = createAntidebotClient({ baseUrl, fetch: options.fetch, signal: options.signal });

    try {
      let statusRes = await client.mcpStatus(profileId, gatewayToken);
      let pingError: string | null = null;
      let controlStatusOk = false;
      const expiresMs = parseExpiresAtMs(statusRes.access_token_expires_at);

      if (!isStopped() && statusRes.status === "connected" && (expiresMs === null || expiresMs - now.getTime() < marginMs)) {
        if (pingsSent > 0) {
          const gapMs = computePingGapMs(pingGapMinMs, pingGapMaxMs, random);
          if (gapMs > 0) {
            await sleep(gapMs, options.signal).catch(() => {});
            if (isStopped()) break;
          }
        }
        pingsSent++;
        try {
          await client.mcpPing(row.elevenlabsMcpUrl ?? profileId, gatewayToken);
          if (!isStopped()) statusRes = await client.mcpStatus(profileId, gatewayToken).catch(() => statusRes);
        } catch (error) {
          if (isStopped()) break;
          pingError = sanitizeSecretText(error instanceof Error ? error.message : String(error), [gatewayToken]);
          let controlError: unknown = null;
          try {
            statusRes = await client.mcpStatus(profileId, gatewayToken);
            controlStatusOk = true;
          } catch (err) {
            controlStatusOk = false;
            controlError = err;
          }
          if (!controlStatusOk && isTransientKeepaliveError(error) && isTransientKeepaliveError(controlError)) {
            throw error;
          }
        }
      }
      if (isStopped()) break;
      streaks.delete(row.id);

      const freshExp = parseExpiresAtMs(statusRes.access_token_expires_at);
      const keepaliveHealthy = pingError !== null && controlStatusOk && statusRes.status === "connected" && !statusRes.last_error && freshExp !== null && freshExp > now.getTime();
      const nextStatus = statusRes.status;
      const nextError = keepaliveHealthy ? null : sanitizeSecretText(statusRes.last_error ?? pingError, [gatewayToken]);

      await deps.db
        .update(keySets)
        .set({
          elevenlabsMcpLastStatus: nextStatus,
          elevenlabsMcpLastError: nextError,
          elevenlabsMcpProxyExitIp: statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp,
          elevenlabsMcpCheckedAt: now,
        })
        .where(rowWhere);

      if (row.elevenlabsMcpLastStatus !== nextStatus) {
        keySetsOf(deps).invalidate(row.id);
        if (deps.bus) await notifyKeySetUsers({ db: deps.db, bus: deps.bus }, row.id).catch(() => {});
      }

      if (DEGRADED_STATUSES.has(nextStatus) && row.elevenlabsMcpLastStatus !== nextStatus) {
        logWarning("antidebot.mcp_keepalive_degraded", `MCP-набор «${row.name}» перешёл в статус ${nextStatus}${nextError ? `: ${nextError}` : ""}`, {
          module: "antidebot/keepalive",
          details: { keySetId: row.id, status: nextStatus },
        });
      } else if (pingError) {
        logWarning("antidebot.mcp_keepalive_ping_failed", `MCP-набор «${row.name}»: ошибка keepalive ping (${pingError})`, {
          module: "antidebot/keepalive",
          details: { keySetId: row.id },
        });
      }
      checked++;
    } catch (error) {
      if (isStopped()) break;
      const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [gatewayToken]) ?? "ошибка проверки MCP";
      logWarning("antidebot.mcp_keepalive_failed", `MCP-набор «${row.name}»: ${safe}`, { module: "antidebot/keepalive", details: { keySetId: row.id } });
      if (row.elevenlabsMcpLastStatus === "connected" && !row.elevenlabsMcpLastError && isTransientKeepaliveError(error)) {
        const nextStreak = (streaks.get(row.id) ?? 0) + 1;
        streaks.set(row.id, nextStreak);
        if (nextStreak < TRANSIENT_ERROR_THRESHOLD) {
          await deps.db.update(keySets).set({ elevenlabsMcpCheckedAt: now }).where(rowWhere).catch(() => {});
          continue;
        }
      }
      await deps.db.update(keySets).set({ elevenlabsMcpLastError: safe, elevenlabsMcpCheckedAt: now }).where(rowWhere).catch(() => {});
    }
  }

  checked += await recoverStalePendingMcp(deps, { pendingStaleMs, fetch: options.fetch, signal: options.signal, isStopped });
  await cleanupArchivedMcpProfiles(deps, { fetch: options.fetch, signal: options.signal, isStopped });
  return checked;
}

const realTimers: JobTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export function createMcpKeepalive(deps: KeepaliveDeps, options: KeepaliveOptions = {}) {
  const timers = options.timers ?? realTimers;
  const firstDelayMs = options.firstDelayMs ?? KEEPALIVE_FIRST_DELAY_MS;
  const intervalMs = options.intervalMs ?? KEEPALIVE_INTERVAL_MS;
  const jitterRatio = options.jitterRatio ?? KEEPALIVE_JITTER_RATIO;
  const random = options.random ?? Math.random;

  let stopped = true;
  let handle: unknown = null;
  let running: Promise<void> | null = null;
  let abortController: AbortController | null = null;
  const transientStreaks = new Map<string, number>();

  const schedule = (ms: number) => {
    handle = timers.setTimeout(() => { handle = null; running = pass().finally(() => { running = null; }); }, ms);
  };

  async function pass(): Promise<void> {
    const controller = new AbortController();
    abortController = controller;
    try {
      await runMcpKeepalivePass(deps, { ...options, random, shouldStop: () => stopped, signal: controller.signal, transientStreaks });
    } catch (error) {
      if (!stopped && !controller.signal.aborted) logError("antidebot.mcp_keepalive_pass_failed", error, { module: "antidebot/keepalive" });
    } finally {
      if (abortController === controller) abortController = null;
      if (!stopped) schedule(computeJitteredIntervalMs(intervalMs, jitterRatio, random));
    }
  }

  return {
    start() { if (stopped) { stopped = false; schedule(firstDelayMs); } },
    async idle() { while (running) await running; },
    async stop() {
      stopped = true;
      abortController?.abort();
      if (handle !== null) timers.clearTimeout(handle);
      handle = null;
      while (running) await running;
    },
  };
}

export type McpKeepalive = ReturnType<typeof createMcpKeepalive>;
