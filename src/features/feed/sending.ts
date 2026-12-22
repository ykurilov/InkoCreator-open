import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedPage, FeedTab } from "@shared/api/feed";
import {
  isSendingItem, nextGroupKey, PREFIX, registerSendingEngine, sendingState, setSendingState, trimmed,
  type MergedFeed, type SendingDraft, type SendingGroup, type SendingHandle, type SendingState,
} from "./sending-store";

export { isSendingItem, noteLaunchItem, sendingState, subscribeSending } from "./sending-store";
export type { SendingDraft, SendingHandle, SendingState } from "./sending-store";

const slotKey = (group: SendingGroup, slot: number) => `${PREFIX}${group.key}:${slot}`;

function tempItem(group: SendingGroup, slot: number): FeedItem {
  const [w, h] = group.draft.aspect.split(":").map(Number);
  const size = w && h && w > 0 && h > 0 ? { width: Math.round(w * 100), height: Math.round(h * 100) } : { width: 100, height: 100 };
  const base = {
    id: slotKey(group, slot),
    generationId: slotKey(group, slot),
    status: "pending" as const,
    ...size,
    thumbhash: null,
    thumbUrl: null,
    previewUrl: null,
    isFavorite: false,
    modelId: group.draft.modelId,
    prompt: "",
    failure: null,
    createdAt: group.createdAt,
  };
  return group.draft.kind === "video"
    ? { ...base, kind: "video", durationMs: null, hasAudio: null, clipUrl: null, videoUrl: null, lastFrameReady: false, fileExpired: false, videoExpiresAt: null }
    : { ...base, kind: "image" };
}

const showsIn = (tab: FeedTab, kind: SendingDraft["kind"]) => tab === "all" || (tab === "images" && kind === "image") || (tab === "videos" && kind === "video");

function ownOf(group: SendingGroup, items: readonly FeedItem[], clientOf: SendingState["clientOf"]) {
  let already = 0;
  const fresh: FeedItem[] = [];
  for (const item of items) {
    if (isSendingItem(item) || clientOf.get(item.generationId) !== group.clientId) continue;
    if (group.known.has(item.id)) already++;
    else fresh.push(item);
  }
  fresh.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { already, fresh: fresh.slice(0, Math.max(0, group.draft.count - already)) };
}

export function mergeSending(tab: FeedTab, items: FeedItem[], current: SendingState): MergedFeed {
  const keys = new Map(current.adopted);
  const temps: FeedItem[] = [];
  for (const group of [...current.groups].reverse()) {
    if (!showsIn(tab, group.draft.kind)) continue;
    const { already, fresh } = ownOf(group, items, current.clientOf);
    fresh.forEach((item, slot) => { if (!keys.has(item.id)) keys.set(item.id, slotKey(group, slot)); });
    for (let slot = group.draft.count - already - 1; slot >= fresh.length; slot--) temps.push(tempItem(group, slot));
  }
  return { items: temps.length > 0 ? [...temps, ...items] : items, keyOf: (id) => keys.get(id) ?? id };
}

function knownIds(client: QueryClient): Set<string> {
  const ids = new Set<string>();
  for (const query of client.getQueryCache().findAll({ queryKey: ["feed"] })) {
    (query.state.data as InfiniteData<FeedPage> | undefined)?.pages?.forEach((page) => page.items.forEach((item) => ids.add(item.id)));
  }
  return ids;
}

export function startSending(client: QueryClient, draft: SendingDraft, clientId: string): SendingHandle {
  const existing = sendingState().groups.find((group) => group.clientId === clientId);
  const group: SendingGroup = existing ?? { key: nextGroupKey(), clientId, draft, createdAt: new Date().toISOString(), known: knownIds(client), holders: 0 };
  group.holders++;
  if (!existing) setSendingState({ ...sendingState(), groups: [...sendingState().groups, group] });
  let settled = false;
  return {
    settle(results) {
      if (settled) return;
      settled = true;
      const clientOf = new Map(sendingState().clientOf);
      for (const item of results ?? []) clientOf.set(item.generationId, clientId);
      trimmed(clientOf);
      if (--group.holders > 0) return setSendingState({ ...sendingState(), clientOf });
      const adopted = new Map(sendingState().adopted);
      const items = client.getQueryData<InfiniteData<FeedPage>>(["feed", "all"])?.pages.flatMap((p) => p.items) ?? [];
      ownOf(group, items, clientOf).fresh.forEach((item, slot) => { if (!adopted.has(item.id)) adopted.set(item.id, slotKey(group, slot)); });
      setSendingState({ groups: sendingState().groups.filter((other) => other !== group), adopted: trimmed(adopted), clientOf });
    },
  };
}

registerSendingEngine({ merge: mergeSending, start: startSending });
