import { useEffect, useRef, type TouchEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { FeedItem, FeedTab } from "@shared/api/feed";
import { useNeighborsQuery, viewerKeys } from "./queries";

const SWIPE_MIN_PX = 50;

export function useNeighbors(tab: FeedTab, id: string, open: (item: FeedItem) => void) {
  const client = useQueryClient();
  const data = useNeighborsQuery(tab, id);
  const prev = data?.prev ?? null;
  const next = data?.next ?? null;

  useEffect(() => {
    for (const item of [prev, next]) {
      if (!item) continue;
      if (!client.getQueryData(viewerKeys.result(item.id))) client.setQueryData(viewerKeys.result(item.id), item);
      if (item.previewUrl) {
        const image = new Image();
        image.decoding = "async";
        image.src = item.previewUrl;
      }
    }
  }, [client, prev, next]);

  const goPrev = () => prev && open(prev);
  const goNext = () => next && open(next);
  const latest = useRef({ goPrev, goNext });
  latest.current = { goPrev, goNext };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if ((event.target as Element | null)?.closest?.("textarea, input, [contenteditable]")) return;
      if (document.querySelector(".yk-overlay, .editor[role='dialog'], .brush[role='dialog']")) return;
      (event.target as Element | null)?.closest?.("button")?.closest<HTMLElement>(".viewer[tabindex]")?.focus({ preventScroll: true });
      (event.key === "ArrowLeft" ? latest.current.goPrev : latest.current.goNext)();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    onTouchStart: (event: TouchEvent) => {
      const touch = event.touches[0];
      touchStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
    },
    onTouchEnd: (event: TouchEvent) => {
      const start = touchStart.current;
      const touch = event.changedTouches[0];
      touchStart.current = null;
      if (!start || !touch) return;
      const dx = touch.clientX - start.x;
      if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) >= Math.abs(touch.clientY - start.y)) (dx > 0 ? goPrev : goNext)();
    },
  };

  return { prev, next, goPrev, goNext, swipe };
}
