import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type TouchEvent } from "react";

export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const target = Math.max(0, Math.min(list.length - 1, to));
  if (target === from) return list as T[];
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item!);
  return next;
}

export function moveById<T>(list: readonly T[], id: T, to: number): T[] {
  const from = list.indexOf(id);
  return from < 0 ? (list as T[]) : moveItem(list, from, to);
}

export const dropIndex = (centers: readonly number[], from: number, y: number): number =>
  centers.filter((center, index) => index !== from && center < y).length;

type Drag = { id: string; from: number; to: number };

export function useSortable(ids: readonly string[], onReorder: (next: string[]) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const latest = useRef({ ids, onReorder });
  latest.current = { ids, onReorder };
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);

  const start = (id: string, event: PointerEvent<HTMLElement>) => {
    const list = event.currentTarget.closest("[data-sortable-list]");
    const centers = (list ? [...list.querySelectorAll<HTMLElement>("[data-sortable-row]")] : []).map((row) => {
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    const from = ids.indexOf(id);
    if (from < 0 || centers.length !== ids.length) return;
    event.preventDefault();
    const { pointerId, clientY: startY } = event;
    let to = from;
    setDrag({ id, from, to });
    const onMove = (move: globalThis.PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      move.preventDefault();
      const next = dropIndex(centers, from, centers[from]! + (move.clientY - startY));
      if (next !== to) setDrag({ id, from, to: (to = next) });
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      stopRef.current = null;
      setDrag(null);
    };
    const onUp = (up: globalThis.PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      stop();
      const next = moveById(latest.current.ids, id, to);
      if (next !== latest.current.ids) latest.current.onReorder(next);
    };
    const onCancel = (cancel: globalThis.PointerEvent) => { if (cancel.pointerId === pointerId) stop(); };
    stopRef.current?.();
    stopRef.current = stop;
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  return {
    order: drag ? moveById(ids, drag.id, drag.to) : [...ids],
    draggingId: drag?.id ?? null,
    gripProps: (id: string) => ({
      onPointerDown: (event: PointerEvent<HTMLElement>) => { if (event.button === 0 && ids.length >= 2) start(id, event); },
      onTouchMove: (event: TouchEvent<HTMLElement>) => event.stopPropagation(),
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        event.stopPropagation();
        const from = ids.indexOf(id);
        const to = from + (event.key === "ArrowUp" ? -1 : 1);
        if (from >= 0 && to >= 0 && to < ids.length) onReorder(moveItem(ids, from, to));
      },
      "aria-keyshortcuts": "ArrowUp ArrowDown",
      "data-dragging": drag?.id === id ? "" : undefined,
    }),
  };
}
