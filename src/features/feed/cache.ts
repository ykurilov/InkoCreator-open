import { infiniteQueryOptions, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedPage, FeedTab } from "@shared/api/feed";
import { api } from "@/lib/api";

export type FeedCache = InfiniteData<FeedPage>;
export const FEED_TABS: readonly FeedTab[] = ["all", "images", "videos", "favorites"];
export const feedKeys = { root: ["feed"] as const, tab: (tab: FeedTab) => ["feed", tab] as const };

const STATUS_ORDER = { pending: 0, failed: 1, ready: 2 } as const;
const MAX_REMOVED_IDS = 500;
const removedIds = new Set<string>();
const favoriteVersions = new WeakMap<QueryClient, Map<string, number>>();
let favoriteSeq = 0;

function nextFavoriteVersion(client: QueryClient, id: string): number {
  let map = favoriteVersions.get(client);
  if (!map) {
    map = new Map();
    favoriteVersions.set(client, map);
  }
  const version = ++favoriteSeq;
  map.set(id, version);
  return version;
}

function rememberRemoved(id: string): void {
  removedIds.delete(id);
  removedIds.add(id);
  if (removedIds.size > MAX_REMOVED_IDS) removedIds.delete(removedIds.values().next().value!);
}

export async function fetchFeedPage(tab: FeedTab, cursor: string | null): Promise<FeedPage> {
  const params = new URLSearchParams({ tab });
  if (cursor) params.set("cursor", cursor);
  return api<FeedPage>(`/api/feed?${params}`);
}

export const feedQueryOptions = (tab: FeedTab) =>
  infiniteQueryOptions({
    queryKey: feedKeys.tab(tab),
    queryFn: ({ pageParam }) => fetchFeedPage(tab, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: Infinity,
  });

export const primeFeed = (client: QueryClient, firstPage: FeedPage): void => {
  removedIds.clear();
  client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [firstPage], pageParams: [null] });
};

export const feedItems = (data: FeedCache | undefined): FeedItem[] => data?.pages.flatMap((p) => p.items) ?? [];
export const newer = (current: FeedItem, incoming: FeedItem): FeedItem =>
  STATUS_ORDER[incoming.status] < STATUS_ORDER[current.status] ? current : incoming;

const belongsTo = (tab: FeedTab, item: FeedItem) =>
  tab === "all" ? true : tab === "images" ? item.kind === "image" : tab === "videos" ? item.kind === "video" : item.isFavorite;

function insertSorted(items: FeedItem[], item: FeedItem): FeedItem[] {
  const i = items.findIndex((other) => other.id < item.id);
  return i === -1 ? [...items, item] : [...items.slice(0, i), item, ...items.slice(i)];
}

function upsert(data: FeedCache, item: FeedItem, tab: FeedTab): FeedCache {
  const current = feedItems(data).find((other) => other.id === item.id);
  if (current) {
    const next = newer(current, item);
    if (next === current) return data;
    const stays = belongsTo(tab, next);
    return { ...data, pages: data.pages.map((p) => ({ ...p, items: stays ? p.items.map((o) => (o.id === item.id ? next : o)) : p.items.filter((o) => o.id !== item.id) })) };
  }
  if (!belongsTo(tab, item) || data.pages.length === 0) return data;
  if (tab === "favorites") {
    const [first, ...rest] = data.pages;
    return { ...data, pages: [{ ...first!, items: [item, ...first!.items] }, ...rest] };
  }
  let index = data.pages.findIndex((p) => !p.items.at(-1) || item.id > p.items.at(-1)!.id);
  if (index === -1) {
    if (data.pages.at(-1)!.nextCursor !== null) return data;
    index = data.pages.length - 1;
  }
  return { ...data, pages: data.pages.map((p, at) => (at === index ? { ...p, items: insertSorted(p.items, item) } : p)) };
}

function updateTabs(client: QueryClient, apply: (data: FeedCache | undefined, tab: FeedTab) => FeedCache | undefined, shouldReapply: () => boolean) {
  for (const tab of FEED_TABS) {
    const key = feedKeys.tab(tab);
    client.setQueryData<FeedCache>(key, (data) => apply(data, tab));
    if (client.isFetching({ queryKey: key, exact: true }) > 0) {
      void client.refetchQueries({ queryKey: key, exact: true }, { cancelRefetch: false }).then(() => {
        if (shouldReapply()) client.setQueryData<FeedCache>(key, (data) => apply(data, tab));
      });
    }
  }
}

export function applyResult(client: QueryClient, item: FeedItem): void {
  if (removedIds.has(item.id)) return;
  if (favoriteVersions.get(client)?.has(item.id)) nextFavoriteVersion(client, item.id);
  updateTabs(client, (data, tab) => (data ? upsert(data, item, tab) : data), () => !removedIds.has(item.id));
  client.setQueryData<FeedItem>(["result", item.id], (data) => (data ? newer(data, item) : data));
  if (item.status === "ready") void client.invalidateQueries({ queryKey: ["result-neighbors"], refetchType: "none" });
}

export function removeResult(client: QueryClient, id: string): void {
  rememberRemoved(id);
  const without = (data: FeedCache | undefined) =>
    !data || !feedItems(data).some((i) => i.id === id) ? data : { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== id) })) };
  updateTabs(client, without, () => removedIds.has(id));
  void client.invalidateQueries({ queryKey: ["result", id] });
  void client.invalidateQueries({ queryKey: ["result-neighbors"] });
}

export function returnResult(client: QueryClient, item: FeedItem): void {
  removedIds.delete(item.id);
  applyResult(client, item);
  client.setQueryData<FeedItem>(["result", item.id], (data) => (data ? newer(data, item) : item));
  if (item.isFavorite) void client.refetchQueries({ queryKey: feedKeys.tab("favorites") });
}

export const prependPending = (client: QueryClient, items: FeedItem[]): void => items.forEach((item) => applyResult(client, item));

export function setFavorite(client: QueryClient, id: string, value: boolean): void {
  const current = FEED_TABS.flatMap((t) => feedItems(client.getQueryData<FeedCache>(feedKeys.tab(t)))).find((i) => i.id === id);
  const version = nextFavoriteVersion(client, id);
  const apply = (data: FeedCache | undefined, tab: FeedTab): FeedCache | undefined => {
    if (!data) return data;
    if (tab === "favorites" && !value) {
      return { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== id) })) };
    }
    if (feedItems(data).some((i) => i.id === id)) {
      return { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.map((i) => (i.id === id ? { ...i, isFavorite: value } : i)) })) };
    }
    if (tab === "favorites" && value && current && data.pages[0]) {
      const [first, ...rest] = data.pages;
      return { ...data, pages: [{ ...first, items: [{ ...current, isFavorite: true }, ...first.items] }, ...rest] };
    }
    return data;
  };
  updateTabs(client, apply, () => !removedIds.has(id) && favoriteVersions.get(client)?.get(id) === version);
}

export const refetchFeed = (client: QueryClient): Promise<void> => client.invalidateQueries({ queryKey: feedKeys.root });
export const hasPending = (client: QueryClient): boolean => feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all"))).some((i) => i.status === "pending");
