import { useSyncExternalStore } from "react";
import { readStored, writeStored } from "@/app/storage";
import { parseFeedView, serializeFeedView, type FeedView } from "./view";

export const FEED_VIEW_STORAGE_KEY = "yk-feed-view";

let current: FeedView | null = null;
const listeners = new Set<() => void>();
const read = () => (current ??= parseFeedView(readStored(FEED_VIEW_STORAGE_KEY)));
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };

export function updateFeedView(change: Partial<FeedView>) {
  current = { ...read(), ...change };
  writeStored(FEED_VIEW_STORAGE_KEY, serializeFeedView(current));
  listeners.forEach((l) => l());
}

export const useFeedView = (): FeedView => useSyncExternalStore(subscribe, read);
