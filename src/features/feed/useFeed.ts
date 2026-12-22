import { useCallback, useEffect, useRef } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedTab } from "@shared/api/feed";
import { feedItems, feedKeys, feedQueryOptions } from "./cache";

const LOAD_AHEAD_PX = 1200;

export type FeedTabState = {
  items: FeedItem[];
  loaded: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  failed: boolean;
  loadMoreFailed: boolean;
  retry: () => void;
};

export function useFeedTab(tab: FeedTab): FeedTabState {
  const query = useInfiniteQuery(feedQueryOptions(tab));
  const { hasNextPage, isFetchingNextPage, fetchNextPage, refetch } = query;
  return {
    items: feedItems(query.data),
    loaded: query.data !== undefined,
    hasMore: hasNextPage,
    loadingMore: isFetchingNextPage,
    loadMore: useCallback(() => { if (hasNextPage && !isFetchingNextPage) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, fetchNextPage]),
    failed: query.isError && query.data === undefined,
    loadMoreFailed: query.isFetchNextPageError,
    retry: useCallback(() => void refetch(), [refetch]),
  };
}

export function useFeedTabCounts(): Record<FeedTab, string | undefined> {
  const states = { all: useFeedTab("all"), images: useFeedTab("images"), videos: useFeedTab("videos"), favorites: useFeedTab("favorites") };
  const label = (s: FeedTabState) => (s.loaded ? `${s.items.length}${s.hasMore ? "+" : ""}` : undefined);
  return { all: label(states.all), images: label(states.images), videos: label(states.videos), favorites: label(states.favorites) };
}

export function useRefreshTab(): (tab: FeedTab) => void {
  const client = useQueryClient();
  return useCallback((tab) => { if (tab !== "all") void client.refetchQueries({ queryKey: feedKeys.tab(tab) }); }, [client]);
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

export function useLoadMoreSentinel(onNear: () => void, enabled: boolean, itemCount: number) {
  const ref = useRef<HTMLDivElement>(null);
  const callback = useRef(onNear);
  callback.current = onNear;
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((entry) => entry.isIntersecting)) callback.current(); },
      { root: scrollParent(el), rootMargin: `0px 0px ${LOAD_AHEAD_PX}px 0px` },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, itemCount]);
  return ref;
}
