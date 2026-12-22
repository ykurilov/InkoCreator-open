import { useLayoutEffect, useRef, type RefObject } from "react";
import { PAGE_GAP_PX, decideTurn, stripOffset, turnDuration } from "./swipe";
import { SPRING_EASING, SPRING_MS } from "./usePhoneSwipes";
import type { DragPhase, HorizontalDrag } from "./useStageGestures";

const TURN_EASING = "cubic-bezier(.2, .8, .2, 1)";
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const translateX = (x: number) => (x ? `translateX(${x}px)` : "");

function stripX(strip: HTMLElement): number {
  const transform = getComputedStyle(strip).transform;
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m41;
}

type Options = {
  stripRef: RefObject<HTMLElement | null>;
  itemId: string;
  hasPrev: boolean;
  hasNext: boolean;
  goPrev: () => void;
  goNext: () => void;
};

export function useStripPaging({ stripRef, itemId, hasPrev, hasNext, goPrev, goNext }: Options) {
  const latest = useRef({ hasPrev, hasNext, goPrev, goNext });
  latest.current = { hasPrev, hasNext, goPrev, goNext };
  const drag = useRef<{ base: number; width: number; x: number } | null>(null);
  const motion = useRef<Animation | null>(null);
  const turn = useRef<{ from: number; speed: number } | null>(null);

  const glide = (from: number, duration: number, easing: string) => {
    const strip = stripRef.current;
    motion.current?.cancel();
    motion.current = null;
    if (!strip) return;
    strip.style.transform = "";
    if (from && duration > 0) motion.current = strip.animate([{ transform: translateX(from) }, { transform: "none" }], { duration, easing });
  };

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const pending = turn.current;
    turn.current = null;
    for (const frame of strip.querySelectorAll<HTMLElement>(".viewer__slide:not(.viewer__slide--current) .viewer__frame")) frame.style.transform = "";
    glide(!pending || reducedMotion() ? 0 : pending.from, !pending || reducedMotion() ? 0 : turnDuration(pending.from, pending.speed), TURN_EASING);
  }, [itemId, stripRef]);

  return (phase: DragPhase, gesture: HorizontalDrag) => {
    if (phase === "move") {
      const strip = stripRef.current;
      if (!strip) return;
      if (!drag.current) {
        const caught = motion.current?.playState === "running";
        const now = caught ? stripX(strip) : 0;
        motion.current?.cancel();
        motion.current = null;
        drag.current = { base: caught ? now - gesture.dx : 0, width: strip.clientWidth, x: now };
      }
      drag.current.x = stripOffset(drag.current.base + gesture.dx, drag.current.width, latest.current.hasPrev, latest.current.hasNext);
      strip.style.transform = translateX(drag.current.x);
    } else if (phase === "end") {
      const state = drag.current;
      drag.current = null;
      if (!state) return;
      const decision = decideTurn(state.x, gesture.velocity, state.width, latest.current.hasPrev, latest.current.hasNext);
      if (decision === "stay") return glide(state.x, reducedMotion() ? 0 : SPRING_MS, SPRING_EASING);
      const page = state.width + PAGE_GAP_PX;
      turn.current = { from: decision === "next" ? state.x + page : state.x - page, speed: Math.abs(gesture.velocity) };
      (decision === "next" ? latest.current.goNext : latest.current.goPrev)();
    } else if (phase === "cancel") {
      const x = drag.current?.x ?? 0;
      drag.current = null;
      glide(x, reducedMotion() ? 0 : SPRING_MS, SPRING_EASING);
    } else {
      drag.current = null;
      glide(0, 0, TURN_EASING);
    }
  };
}
