import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { FavoriteResponse, FeedItem } from "@shared/api/feed";
import { api } from "@/lib/api";
import { viewerKeys } from "@/features/viewer/queries";
import { FEED_TABS, feedKeys, setFavorite } from "./cache";

type Waiter = { version: number; resolve: () => void; reject: (error: unknown) => void };
type FavoriteQueue = {
  committed: boolean; confirmed: boolean; desired: boolean; version: number; running: boolean;
  item: FeedItem; staleKeys: Map<string, QueryKey>; waiters: Waiter[];
};

const queuesByClient = new WeakMap<QueryClient, Map<string, FavoriteQueue>>();

function clientQueues(client: QueryClient): Map<string, FavoriteQueue> {
  let map = queuesByClient.get(client);
  if (!map) { map = new Map(); queuesByClient.set(client, map); }
  return map;
}

function applyFavorite(client: QueryClient, item: FeedItem, next: boolean): void {
  setFavorite(client, item.id, next);
  client.setQueryData<FeedItem>(viewerKeys.result(item.id), (cur) => ({ ...(cur ?? item), isFavorite: next }));
}

function settleWaiters(queue: FavoriteQueue, upToVersion: number, error?: unknown): void {
  queue.waiters = queue.waiters.filter((w) => {
    if (w.version > upToVersion) return true;
    if (error !== undefined) w.reject(error); else w.resolve();
    return false;
  });
}

export function toggleFavorite(client: QueryClient, item: FeedItem, value: boolean): Promise<void> {
  const queues = clientQueues(client);
  let queue = queues.get(item.id);
  if (!queue) {
    queue = { committed: !value, confirmed: false, desired: value, version: 0, running: false, item, staleKeys: new Map(), waiters: [] };
    queues.set(item.id, queue);
  }
  queue.item = item;
  queue.desired = value;
  const myVersion = ++queue.version;

  const stale = [...FEED_TABS.map((t) => feedKeys.tab(t)), viewerKeys.result(item.id)].filter((queryKey) => client.isFetching({ queryKey }) > 0);
  stale.forEach((k) => queue.staleKeys.set(JSON.stringify(k), k));
  const cancelled = stale.length > 0 ? Promise.all(stale.map((queryKey) => client.cancelQueries({ queryKey }))) : null;

  applyFavorite(client, item, value);
  const resultPromise = new Promise<void>((resolve, reject) => queue!.waiters.push({ version: myVersion, resolve, reject }));

  if (cancelled) void cancelled.then(() => { if (queues.get(item.id) === queue) applyFavorite(client, queue.item, queue.desired); });
  if (!queue.running) { queue.running = true; void runQueue(client, queues, item.id, queue, cancelled); }
  return resultPromise;
}

async function runQueue(client: QueryClient, queues: Map<string, FavoriteQueue>, resultId: string, queue: FavoriteQueue, initialCancel: Promise<unknown> | null): Promise<void> {
  try {
    if (initialCancel) { await initialCancel; applyFavorite(client, queue.item, queue.desired); }
    let processedVersion = 0;
    while (processedVersion < queue.version) {
      const targetVersion = queue.version;
      const target = queue.desired;
      if (queue.confirmed && target === queue.committed) {
        processedVersion = targetVersion;
        settleWaiters(queue, targetVersion);
        continue;
      }
      try {
        await api<FavoriteResponse>(`/api/results/${resultId}/favorite`, { method: target ? "PUT" : "DELETE" });
        queue.committed = target;
        queue.confirmed = true;
        processedVersion = targetVersion;
        settleWaiters(queue, targetVersion);
      } catch (error) {
        processedVersion = targetVersion;
        if (queue.version > targetVersion) { queue.confirmed = false; settleWaiters(queue, targetVersion); }
        else { applyFavorite(client, queue.item, queue.committed); settleWaiters(queue, targetVersion, error); break; }
      }
    }
  } finally {
    if (queues.get(resultId) === queue) queues.delete(resultId);
    queue.staleKeys.forEach((queryKey) => void client.refetchQueries({ queryKey }));
  }
}
