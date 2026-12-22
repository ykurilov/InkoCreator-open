import { useEffect, useMemo, useRef, type PointerEvent } from "react";
import { createIntent } from "./intent";
import { allowIntentPreload, currentConnection } from "./preload-policy";

const TAP_SLOP_PX = 10;

export function useIntentHandlers(action: () => void | (() => void)) {
  const latest = useRef(action);
  latest.current = action;
  const intent = useMemo(() => createIntent(() => latest.current(), { speculative: () => allowIntentPreload(currentConnection()) }), []);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => intent.leave, [intent]);
  return useMemo(() => ({
    onPointerEnter: (e: PointerEvent) => { if (e.pointerType === "mouse") intent.hover(); },
    onPointerLeave: intent.leave,
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse") return intent.now();
      touchStart.current = { x: e.clientX, y: e.clientY };
      intent.press();
    },
    onPointerMove: (e: PointerEvent) => {
      const start = touchStart.current;
      if (e.pointerType === "mouse" || !start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP_PX) {
        touchStart.current = null;
        intent.leave();
      }
    },
    onPointerUp: (e: PointerEvent) => {
      if (e.pointerType === "mouse") return;
      touchStart.current = null;
      intent.release();
    },
    onPointerCancel: () => { touchStart.current = null; intent.leave(); },
    onFocus: intent.hover,
    onBlur: intent.leave,
  }), [intent]);
}
