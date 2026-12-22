import type { QueryClient } from "@tanstack/react-query";
import type { FeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { quietApi } from "@/lib/api";
import { findCachedResult, generationPath, generationQueryOptions, viewerKeys } from "./queries";

export const MAX_PARALLEL_DETAILS = 2;
let inFlight = 0;

export type Prefetch = { done: Promise<void>; cancel: () => void };
const finished: Prefetch = { done: Promise.resolve(), cancel: () => {} };

export function prefetchWorkDetails(client: QueryClient, item: Pick<FeedItem, "status" | "generationId">): Prefetch {
  if (item.status === "pending" || inFlight >= MAX_PARALLEL_DETAILS) return finished;
  const key = viewerKeys.generation(item.generationId);
  const state = client.getQueryState(key);
  if (state?.data !== undefined || state?.fetchStatus === "fetching") return finished;
  inFlight += 1;
  const done = client
    .prefetchQuery({ ...generationQueryOptions(item.generationId), queryFn: ({ signal }) => quietApi<GenerationDetails>(generationPath(item.generationId), { signal }), retry: false })
    .catch(() => {})
    .finally(() => { inFlight -= 1; });
  return {
    done,
    cancel: () => {
      if (!client.getQueryCache().find({ queryKey: key })?.getObserversCount()) void client.cancelQueries({ queryKey: key });
    },
  };
}

export async function prefetchOpenedWork(client: QueryClient, resultId: string): Promise<void> {
  const item = findCachedResult(client, resultId);
  if (item) await prefetchWorkDetails(client, item).done;
}
