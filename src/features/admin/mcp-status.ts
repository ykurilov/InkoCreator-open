import type { QueryClient } from "@tanstack/react-query";
import type { ChipTone } from "@ykurilov/ds-react";
import type { AdminKeySet, AntidebotMcpStatusResponse, KeySetsResponse } from "@shared/api/key-sets";
import { adminKeys } from "./admin-api";

/** Согласован с `PENDING_STALE_MS` на сервере (`server/antidebot/keepalive.ts`). */
export const MCP_PENDING_TTL_MS = 15 * 60_000;
export type McpStateKind = "connected" | "pending" | "quarantined" | "broken" | "idle";
export type McpConnectionView = { kind: McpStateKind; label: string; tone: ChipTone; isRecovery: boolean };

const MCP_ERROR_STATUSES = new Set(["error", "quarantined", "expired", "failed"]);

export function mcpConnectionView(keySet: AdminKeySet, polling: boolean, nowMs = Date.now()): McpConnectionView {
  const status = keySet.elevenlabsMcpLastStatus;
  if (polling) return { kind: "pending", label: "Ждём подтверждения в браузере", tone: "live", isRecovery: false };
  if (status === "pending") {
    if (mcpPendingDeadline(keySet, nowMs) !== null) {
      return { kind: "pending", label: "Ждём подтверждения в браузере", tone: "live", isRecovery: false };
    }
    return { kind: "broken", label: "Подтверждение истекло", tone: "danger", isRecovery: true };
  }
  if (status === "quarantined") return { kind: "quarantined", label: "Прокси недоступен", tone: "danger", isRecovery: true };
  const broken =
    status === "error" || status === "expired" || status === "failed" ||
    Boolean(keySet.elevenlabsMcpLastError) || keySet.keyUnreadable ||
    (status === "disconnected" && (keySet.elevenlabsMcpConnected || keySet.elevenlabsMcpConnectedAt !== null));
  if (broken) return { kind: "broken", label: "Соединение разорвано", tone: "danger", isRecovery: true };
  if (keySet.elevenlabsMcpConnected) return { kind: "connected", label: "MCP подключён", tone: "success", isRecovery: false };
  return { kind: "idle", label: "Не подключён", tone: "neutral", isRecovery: false };
}

export function formatProxyLocation(exitIp: string | null, country: string | null): string | null {
  const parts = [exitIp?.trim(), country?.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function humanizeMcpError(raw: string | null): string | null {
  const text = raw?.trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower.includes("quarantined")) return `Прокси заблокирован или недоступен. Проверьте его или укажите другой прокси (${text}).`;
  if (/econnrefused|etimedout|timeout/.test(lower)) return `Не удалось связаться через прокси или с сервером браузера (${text}).`;
  if (/401|unauthorized|invalid_token|expired/.test(lower)) return `Сессия ElevenLabs истекла — нажмите «Восстановить подключение» и подтвердите вход в браузере (${text}).`;
  return text;
}

export const splitCreditsPair = (totalCredits: number): [number, number] => {
  const first = Math.floor(totalCredits / 2);
  return [first, totalCredits - first];
};

export function isKeySetProblematic(keySet: AdminKeySet, nowMs = Date.now()): boolean {
  const view = mcpConnectionView(keySet, false, nowMs);
  return keySet.keyUnreadable || view.kind === "broken" || view.kind === "quarantined";
}

export function sortKeySetsByPriority(sets: readonly AdminKeySet[]): AdminKeySet[] {
  return sets
    .map((set, index) => ({
      set,
      index,
      priority: set.users > 0 && isKeySetProblematic(set) ? 0 : 1,
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.set);
}

export function formatRemainingCountdown(remainingSeconds: number): string {
  const clamped = Math.max(0, Math.floor(remainingSeconds));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function sameUserIdOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function formatLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function dateInputAfterDays(days: number, now = new Date()): string {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return formatLocalDateInput(next);
}

export function dateInputEndOfMonth(now = new Date()): string {
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return formatLocalDateInput(end);
}

export function patchKeySetInCache(queryClient: QueryClient, updated: AdminKeySet): void {
  queryClient.setQueryData<KeySetsResponse>(adminKeys.keySets, (current) => {
    if (!current) return current;
    const exists = current.keySets.some((item) => item.id === updated.id);
    return { ...current, keySets: exists ? current.keySets.map((item) => (item.id === updated.id ? updated : item)) : [updated, ...current.keySets] };
  });
}

export function keySetOptionView(set: AdminKeySet, currentKeySetId?: string | null): { label: string; disabled: boolean } {
  const notes: string[] = [];
  let disabled = false;
  if (set.elevenlabsMcpMaxUsers !== null) {
    const maxUsers = set.elevenlabsMcpMaxUsers;
    const full = set.users >= maxUsers;
    notes.push(full ? `MCP · ${set.users} из ${maxUsers} — мест нет` : `MCP · ${set.users} из ${maxUsers}`);
    disabled = full && set.id !== currentKeySetId;
  } else {
    notes.push("MCP");
  }
  if (!set.enabled) notes.push("выключен");
  else if (set.archived) notes.push("в архиве");
  return { label: `${set.name} (${notes.join(", ")})`, disabled };
}

export function mcpPendingDeadline(keySet: AdminKeySet, nowMs = Date.now()): number | null {
  if (keySet.archived || keySet.elevenlabsMcpLastStatus !== "pending") return null;
  const startedAt = Date.parse(keySet.elevenlabsMcpCheckedAt ?? keySet.updatedAt ?? "");
  if (!Number.isFinite(startedAt)) return null;
  const deadline = startedAt + MCP_PENDING_TTL_MS;
  return nowMs < deadline ? deadline : null;
}

export type KeySetExpansionState = {
  expandedIds: ReadonlySet<string>;
  appliedAutoKeys: ReadonlySet<string>;
};

export function createKeySetExpansionState(): KeySetExpansionState {
  return { expandedIds: new Set(), appliedAutoKeys: new Set() };
}

export function syncKeySetExpansion(
  state: KeySetExpansionState,
  sets: readonly AdminKeySet[],
  targetSetId: string | null,
  nowMs = Date.now(),
): KeySetExpansionState {
  const triggers: Array<{ id: string; key: string }> = [];
  if (targetSetId) {
    triggers.push({ id: targetSetId, key: `target:${targetSetId}` });
  }
  for (const set of sets) {
    if (mcpPendingDeadline(set, nowMs) !== null) {
      triggers.push({ id: set.id, key: `pending:${set.id}:${set.elevenlabsMcpCheckedAt ?? set.updatedAt}` });
    }
  }
  const fresh = triggers.filter((trigger) => !state.appliedAutoKeys.has(trigger.key));
  if (fresh.length === 0) return state;

  const expandedIds = new Set(state.expandedIds);
  const appliedAutoKeys = new Set(state.appliedAutoKeys);
  for (const trigger of fresh) {
    expandedIds.add(trigger.id);
    appliedAutoKeys.add(trigger.key);
  }
  return { expandedIds, appliedAutoKeys };
}

export function toggleKeySetExpanded(state: KeySetExpansionState, id: string): KeySetExpansionState {
  const expandedIds = new Set(state.expandedIds);
  if (expandedIds.has(id)) expandedIds.delete(id);
  else expandedIds.add(id);
  return { expandedIds, appliedAutoKeys: state.appliedAutoKeys };
}

export function expandKeySet(state: KeySetExpansionState, id: string): KeySetExpansionState {
  if (state.expandedIds.has(id)) return state;
  const expandedIds = new Set(state.expandedIds);
  expandedIds.add(id);
  return { expandedIds, appliedAutoKeys: state.appliedAutoKeys };
}

export type McpPollStepOutcome =
  | { kind: "continue"; keySet: AdminKeySet }
  | { kind: "connected"; keySet: AdminKeySet; browserStopped: boolean }
  | { kind: "error"; keySet: AdminKeySet; message: string }
  | { kind: "stopped"; keySet: AdminKeySet };

function outcomeOf(res: AntidebotMcpStatusResponse, allowConnected: boolean): McpPollStepOutcome | null {
  if (MCP_ERROR_STATUSES.has(res.status)) {
    return { kind: "error", keySet: res.keySet, message: humanizeMcpError(res.lastError) ?? "Не удалось завершить подключение MCP. Попробуйте ещё раз." };
  }
  if (res.status === "pending") return { kind: "continue", keySet: res.keySet };
  if (res.status === "disconnected") return { kind: "stopped", keySet: res.keySet };
  if (allowConnected) {
    if (res.connectedInApp) return { kind: "connected", keySet: res.keySet, browserStopped: res.browserStopped };
    if (res.status === "connected") {
      const appStatus = res.keySet.elevenlabsMcpLastStatus;
      if (appStatus && MCP_ERROR_STATUSES.has(appStatus)) {
        return { kind: "error", keySet: res.keySet, message: humanizeMcpError(res.lastError ?? res.keySet.elevenlabsMcpLastError) ?? "Не удалось завершить подключение MCP. Попробуйте ещё раз." };
      }
      if (appStatus !== "pending") return { kind: "stopped", keySet: res.keySet };
    }
  }
  return null;
}

export async function pollMcpStep(params: {
  getStatus: () => Promise<AntidebotMcpStatusResponse>;
  finalize: () => Promise<AntidebotMcpStatusResponse>;
  pendingAttempt: boolean;
}): Promise<McpPollStepOutcome> {
  const result = await params.getStatus();
  const early = outcomeOf(result, false);
  if (early) return early;
  if (result.status !== "connected") return { kind: "continue", keySet: result.keySet };
  if (result.connectedInApp && !params.pendingAttempt) return { kind: "connected", keySet: result.keySet, browserStopped: result.browserStopped };
  const finalized = await params.finalize();
  return outcomeOf(finalized, true) ?? { kind: "continue", keySet: finalized.keySet };
}
