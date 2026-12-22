import { useMemo, useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedTab } from "@shared/api/feed";

export type SendingDraft = { kind: "image" | "video"; modelId: string; count: number; aspect: string };
export type SendingGroup = { key: string; clientId: string; draft: SendingDraft; createdAt: string; known: ReadonlySet<string>; holders: number };
export type SendingState = { groups: readonly SendingGroup[]; adopted: ReadonlyMap<string, string>; clientOf: ReadonlyMap<string, string> };
export type SendingHandle = { settle(results: FeedItem[] | null): void };
export type MergedFeed = { items: FeedItem[]; keyOf: (id: string) => string };

export const PREFIX = "sending:";
export const REMEMBER_MAX = 200;
const ENGINE_WAIT_MS = 250;

type SendingEngine = {
  merge: (tab: FeedTab, items: FeedItem[], current: SendingState) => MergedFeed;
  start: (client: QueryClient, draft: SendingDraft, clientId: string) => SendingHandle;
};
let engine: SendingEngine | null = null;
let state: SendingState = { groups: [], adopted: new Map(), clientOf: new Map() };
const listeners = new Set<() => void>();
let counter = 0;

export const registerSendingEngine = (next: SendingEngine) => { engine = next; };
export const preloadSending = () => { void import("./sending").catch(() => {}); };

export async function startSendingWhenReady(client: QueryClient, draft: SendingDraft, clientId: string): Promise<SendingHandle | null> {
  if (!engine) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([import("./sending").then(() => {}, () => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, ENGINE_WAIT_MS)))]);
    clearTimeout(timer);
  }
  return engine ? engine.start(client, draft, clientId) : null;
}

export const nextGroupKey = (): string => String(++counter);

export function trimmed<K, V>(map: Map<K, V>): Map<K, V> {
  while (map.size > REMEMBER_MAX) map.delete(map.keys().next().value!);
  return map;
}

export const setSendingState = (next: SendingState) => {
  state = next;
  listeners.forEach((notify) => notify());
};
export const sendingState = (): SendingState => state;
export const subscribeSending = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const isSendingItem = (item: FeedItem): boolean => item.id.startsWith(PREFIX);

export function noteLaunchItem(clientId: string, item: FeedItem): void {
  if (state.clientOf.get(item.generationId) === clientId) return;
  setSendingState({ ...state, clientOf: trimmed(new Map(state.clientOf).set(item.generationId, clientId)) });
}

export function useSendingFeed(tab: FeedTab, items: FeedItem[]): MergedFeed {
  const current = useSyncExternalStore(subscribeSending, sendingState);
  return useMemo(() => (engine ? engine.merge(tab, items, current) : { items, keyOf: (id: string) => id }), [tab, items, current]);
}
