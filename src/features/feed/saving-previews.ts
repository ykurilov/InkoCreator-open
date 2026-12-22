import { useSyncExternalStore } from "react";

const KEEP = 12;
const previews = new Map<string, string>();
const listeners = new Set<() => void>();
const release = (url: string) => { if (url.startsWith("blob:")) URL.revokeObjectURL(url); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };

export function rememberSavingPreview(resultId: string, url: string): void {
  const old = previews.get(resultId);
  if (old && old !== url) release(old);
  previews.delete(resultId);
  previews.set(resultId, url);
  while (previews.size > KEEP) {
    const [oldest, oldestUrl] = previews.entries().next().value as [string, string];
    previews.delete(oldest);
    release(oldestUrl);
  }
  listeners.forEach((notify) => notify());
}

export const useSavingPreview = (resultId: string): string | null => useSyncExternalStore(subscribe, () => previews.get(resultId) ?? null);
