import { useCallback, useRef, useSyncExternalStore } from "react";
import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedTab, ResultNeighbors } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { api } from "@/lib/api";
import { FEED_TABS, feedItems, feedKeys, newer, type FeedCache } from "@/features/feed/cache";

export const viewerKeys = {
  result: (id: string) => ["result", id] as const,
  generation: (id: string) => ["generation", id] as const,
  neighbors: (tab: FeedTab, id: string) => ["result-neighbors", tab, id] as const,
};

export function findInFeed(client: QueryClient, id: string): FeedItem | undefined {
  for (const tab of FEED_TABS) {
    const item = feedItems(client.getQueryData<FeedCache>(feedKeys.tab(tab))).find((other) => other.id === id);
    if (item) return item;
  }
  return undefined;
}

export const findCachedResult = (client: QueryClient, id: string): FeedItem | undefined =>
  findInFeed(client, id) ?? client.getQueryData<FeedItem>(viewerKeys.result(id));

export const viewerResultQueryOptions = (client: QueryClient, id: string) =>
  queryOptions({
    queryKey: viewerKeys.result(id),
    queryFn: async () => {
      const fresh = await api<FeedItem>(`/api/results/${id}`);
      const current = findCachedResult(client, id);
      return current ? newer(current, fresh) : fresh;
    },
    initialData: () => findCachedResult(client, id),
    staleTime: Infinity,
    retry: false,
  });

export const useViewerResult = (id: string) => useQuery(viewerResultQueryOptions(useQueryClient(), id));

export const generationPath = (generationId: string) => `/api/generations/${generationId}`;

export const generationQueryOptions = (generationId: string) =>
  queryOptions({ queryKey: viewerKeys.generation(generationId), queryFn: () => api<GenerationDetails>(generationPath(generationId)), staleTime: Infinity });

export const useGenerationDetails = (generationId: string | undefined) =>
  useQuery({ ...generationQueryOptions(generationId ?? ""), enabled: generationId !== undefined });

export function neighborsFromCache(client: QueryClient, tab: FeedTab, id: string): ResultNeighbors | undefined {
  const data = client.getQueryData<FeedCache>(feedKeys.tab(tab));
  if (!data) return undefined;
  const list = feedItems(data).filter((item) => item.status === "ready");
  const index = list.findIndex((item) => item.id === id);
  if (index === -1) return undefined;
  const next = list[index + 1];
  if (!next && data.pages.at(-1)?.nextCursor !== null) return undefined;
  return { prev: list[index - 1] ?? null, next: next ?? null };
}

export const currentNeighbors = (client: QueryClient, tab: FeedTab, id: string): ResultNeighbors | undefined =>
  neighborsFromCache(client, tab, id) ?? client.getQueryData<ResultNeighbors>(viewerKeys.neighbors(tab, id));

export function useNeighborsQuery(tab: FeedTab, id: string, enabled = true): ResultNeighbors | undefined {
  const client = useQueryClient();
  useQuery({
    queryKey: viewerKeys.neighbors(tab, id),
    queryFn: () => api<ResultNeighbors>(`/api/results/${id}/neighbors?tab=${tab}`),
    initialData: () => neighborsFromCache(client, tab, id),
    staleTime: 30_000,
    retry: false,
    enabled,
  });
  const last = useRef<{ key: string; value: ResultNeighbors | undefined }>({ key: "", value: undefined });
  const read = () => {
    const value = currentNeighbors(client, tab, id);
    const key = value ? `${value.prev?.id ?? "-"}|${value.next?.id ?? "-"}` : "";
    if (key !== last.current.key) last.current = { key, value };
    return last.current.value;
  };
  const subscribe = useCallback((listener: () => void) => client.getQueryCache().subscribe(listener), [client]);
  return useSyncExternalStore(subscribe, read, read);
}
