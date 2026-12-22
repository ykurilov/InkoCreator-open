import { useCallback, useEffect, useState } from "react";
import type { AnnotationFont } from "@shared/photo-edit/annotation-text";
import { buildReplaced, withoutStaleReload } from "@/lib/staleBuildReload";

const RETRY_DELAYS_MS = [1_000, 3_000];

export function fontLoader(importFont: () => Promise<AnnotationFont>, delays: readonly number[] = RETRY_DELAYS_MS) {
  let loading: Promise<AnnotationFont> | null = null;
  const attempt = async (): Promise<AnnotationFont> => {
    for (let i = 0; ; i += 1) {
      try {
        return await importFont();
      } catch (error) {
        if (i >= delays.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, delays[i]));
      }
    }
  };
  return (): Promise<AnnotationFont> => (loading ??= attempt().catch((error: unknown) => { loading = null; throw error; }));
}

let loaded: AnnotationFont | null = null;
export const loadAnnotationFont = fontLoader(() =>
  withoutStaleReload(() => import("@shared/photo-edit/annotation-font")).then((module) => (loaded = module.ANNOTATION_FONT)),
);

export type AnnotationFontState = { font: AnnotationFont | null; failed: boolean; stale: boolean; retry: () => void };

export function useAnnotationFont(needed: boolean): AnnotationFontState {
  const [font, setFont] = useState<AnnotationFont | null>(loaded);
  const [failed, setFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needed || font) return;
    let alive = true;
    setFailed(false);
    loadAnnotationFont().then(
      (next) => alive && setFont(next),
      async () => {
        const replaced = await buildReplaced();
        if (!alive) return;
        setStale(replaced);
        setFailed(true);
      },
    );
    return () => { alive = false; };
  }, [needed, font, attempt]);
  return { font, failed, stale, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
