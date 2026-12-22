import type { QueryClient } from "@tanstack/react-query";
import type { VideoFeedItem } from "@shared/api/feed";
import { feedKeys } from "@/features/feed/cache";
import { viewerKeys } from "./queries";

export function isVideoExpiredByTime(expiresAtIso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAtIso) return false;
  const expiresMs = Date.parse(expiresAtIso);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

export async function refreshIfVideoExpired(
  client: QueryClient,
  item: Pick<VideoFeedItem, "id" | "videoExpiresAt">,
  options: { nowMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  let expired = isVideoExpiredByTime(item.videoExpiresAt, options.nowMs);
  if (!expired) {
    try {
      const res = await fetch(`/api/results/${item.id}/download`, { method: "HEAD", credentials: "include", signal: options.signal });
      expired = res.status === 410;
    } catch { return false; }
  }
  if (!expired || options.signal?.aborted) return false;
  void client.invalidateQueries({ queryKey: viewerKeys.result(item.id) });
  void client.invalidateQueries({ queryKey: feedKeys.root });
  return true;
}
