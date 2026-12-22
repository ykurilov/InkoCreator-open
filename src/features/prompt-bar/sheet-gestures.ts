import { useEffect, useRef, type RefObject } from "react";

const SETTLE_MS = 240;
const EASING = "cubic-bezier(.2, .8, .2, 1)";
const SCRIM = 0.5;
const CLOSE_SHARE = 0.25;
const CLOSE_SPEED = 0.5;
const SHEET_MARK = "settingsSheet";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const scrim = (y: number, h: number) => `rgb(0 0 0 / ${SCRIM * (1 - Math.min(1, Math.max(0, y / h)))})`;
const markedWith = (mark: string) => (window.history.state as Record<string, unknown> | null)?.[mark] === true;

export function useSwipeDownToClose(open: boolean, bodyRef: RefObject<HTMLElement | null>, headSelector: string, onClose: () => void) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const panel = open ? bodyRef.current?.closest<HTMLElement>(".yk-sheet") : null;
    const overlay = panel?.closest<HTMLElement>(".yk-overlay");
    if (!panel || !overlay) return undefined;

    let start: { x: number; y: number } | null = null;
    let dragging = false;
    let dy = 0;
    let samples: { y: number; t: number }[] = [];

    const settle = (close: boolean) => {
      const h = panel.offsetHeight;
      const to = close ? h : 0;
      const opts = { duration: reducedMotion() ? 0 : SETTLE_MS, easing: EASING, fill: "forwards" } as const;
      const moves = [
        panel.animate([{ transform: `translateY(${dy}px)` }, { transform: `translateY(${to}px)` }], opts),
        overlay.animate([{ backgroundColor: scrim(dy, h) }, { backgroundColor: scrim(to, h) }], opts),
      ];
      void Promise.allSettled(moves.map((m) => m.finished)).then(() => {
        if (close) return closeRef.current();
        panel.style.transform = "";
        overlay.style.backgroundColor = "";
        moves.forEach((m) => m.cancel());
      });
    };

    const onStart = (e: TouchEvent) => {
      const f = e.touches[0];
      const onHead = e.target instanceof Element && e.target.closest(headSelector) !== null;
      start = e.touches.length === 1 && f && (onHead || panel.scrollTop <= 0) ? { x: f.clientX, y: f.clientY } : null;
      dragging = false;
      dy = 0;
      samples = [];
    };
    const onMove = (e: TouchEvent) => {
      const f = e.touches[0];
      if (!start || !f) return;
      const nextDy = f.clientY - start.y;
      if (!dragging) {
        if (nextDy <= 0 || Math.abs(nextDy) < Math.abs(f.clientX - start.x)) { start = null; return; }
        dragging = true;
      }
      e.preventDefault();
      dy = Math.max(0, nextDy);
      const now = performance.now();
      samples = [...samples.filter((s) => now - s.t < 100), { y: dy, t: now }];
      panel.style.transform = `translateY(${dy}px)`;
      overlay.style.backgroundColor = scrim(dy, panel.offsetHeight);
    };
    const onEnd = () => {
      if (!dragging) return;
      const first = samples[0], last = samples.at(-1);
      const speed = first && last && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
      dragging = false;
      start = null;
      settle(dy > panel.offsetHeight * CLOSE_SHARE || speed > CLOSE_SPEED);
    };

    panel.addEventListener("touchstart", onStart, { passive: true });
    panel.addEventListener("touchmove", onMove, { passive: false });
    panel.addEventListener("touchend", onEnd);
    panel.addEventListener("touchcancel", onEnd);
    return () => {
      panel.removeEventListener("touchstart", onStart);
      panel.removeEventListener("touchmove", onMove);
      panel.removeEventListener("touchend", onEnd);
      panel.removeEventListener("touchcancel", onEnd);
    };
  }, [open, bodyRef, headSelector]);
}

export function useBackToClose(open: boolean, setOpen: (open: boolean) => void, mark = SHEET_MARK) {
  const leaving = useRef<{ then?: () => void } | null>(null);
  const shown = useRef(false);
  const leave = (then?: () => void) => { leaving.current = { then }; window.history.back(); };
  const marked = () => markedWith(mark);
  const push = () => { if (!marked()) window.history.pushState({ ...(window.history.state as object | null), [mark]: true }, ""); };

  useEffect(() => {
    const onPop = () => { const then = leaving.current?.then; leaving.current = null; then?.(); };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    shown.current = true;
    if (!leaving.current) push();
    const onPop = () => { if (!marked()) setOpen(false); };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      shown.current = false;
      queueMicrotask(() => { if (!shown.current && !leaving.current && marked()) leave(); });
    };
  }, [open, setOpen, mark]);

  return {
    open: () => { push(); setOpen(true); },
    close: (then?: () => void) => {
      setOpen(false);
      if (leaving.current) { if (then) leaving.current.then = then; return; }
      if (!marked()) return then?.();
      leave(then);
    },
  };
}

export function useBackClosesSheet(mobile: boolean, onClose: () => void, busy = false): () => void {
  const closing = useRef(false);
  const back = useBackToClose(mobile, (open) => {
    if (open) return;
    if (busy && !closing.current) return back.open();
    onClose();
  });
  useEffect(() => { if (mobile) back.open(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [mobile]);
  return mobile ? () => { closing.current = true; back.close(); } : onClose;
}
