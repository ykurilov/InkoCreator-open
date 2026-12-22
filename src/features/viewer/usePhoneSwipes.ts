import { useEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { flyHome } from "./flight";
import { decideRelease, lockAxis, pullLook, releaseVelocity, sheetLift, type Sample } from "./swipe";
import type { DragPhase, VerticalDrag } from "./useStageGestures";

export const SPRING_MS = 320;
export const SPRING_EASING = "cubic-bezier(.3, 1.25, .5, 1)";
const SHEET_MS = 260, SHEET_EASING = "cubic-bezier(.2, .8, .2, 1)", BACKDROP_OPACITY = 0.55, SHEET_SCRIM = 0.5;
const ms = (duration: number) => (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : duration);
const scrim = (lift: number, height: number) => `rgb(0 0 0 / ${SHEET_SCRIM * (1 - Math.min(1, Math.max(0, lift / height)))})`;
const translateY = (y: number) => `translateY(${y}px)`;

type SheetParts = { panel: HTMLElement; overlay: HTMLElement; height: number };
function sheetParts(): SheetParts | null {
  const panel = document.querySelector<HTMLElement>(".yk-sheet");
  const overlay = panel?.closest<HTMLElement>(".yk-overlay");
  return panel && overlay ? { panel, overlay, height: panel.offsetHeight } : null;
}
function stopAll(moves: { current: Animation[] }) {
  for (const move of moves.current) move.cancel();
  moves.current = [];
}
function sheetY(panel: HTMLElement): number {
  const transform = getComputedStyle(panel).transform;
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
}
function positionSheet({ panel, overlay }: { panel: HTMLElement; overlay: HTMLElement }, y: number, height: number) {
  panel.style.animation = overlay.style.animation = "none";
  panel.style.transform = translateY(y);
  overlay.style.backgroundColor = scrim(y, height);
}

async function settleSheet({ panel, overlay, height }: SheetParts, fromY: number, open: boolean, moves: { current: Animation[] }) {
  stopAll(moves);
  const toY = open ? 0 : height;
  const options = { duration: ms(SHEET_MS), easing: SHEET_EASING, fill: "forwards" } as const;
  const current = [
    panel.animate([{ transform: translateY(fromY) }, { transform: translateY(toY) }], options),
    overlay.animate([{ backgroundColor: scrim(fromY, height) }, { backgroundColor: scrim(toY, height) }], options),
  ];
  moves.current = current;
  const results = await Promise.allSettled(current.map((move) => move.finished));
  if (results.some((r) => r.status === "rejected")) return false;
  if (moves.current === current) moves.current = [];
  if (!open) return true;
  panel.style.transform = overlay.style.backgroundColor = "";
  for (const move of current) move.cancel();
  return true;
}

type Options = {
  rootRef: RefObject<HTMLElement | null>; stageRef: RefObject<HTMLElement | null>; frameRef: RefObject<HTMLElement | null>;
  dimRef: RefObject<HTMLElement | null>; resultId: string; sheetOpen: boolean;
  openSheet: () => void; closeSheet: () => void; close: () => void;
};

export function usePhoneSwipes({ rootRef, stageRef, frameRef, dimRef, resultId, sheetOpen, openSheet, closeSheet, close }: Options) {
  const latest = useRef({ resultId, openSheet, closeSheet, close });
  latest.current = { resultId, openSheet, closeSheet, close };
  const pull = useRef<{ height: number; backdrop: number } | null>(null);
  const rising = useRef<SheetParts | null>(null);
  const springs = useRef<Animation[]>([]);
  const sheetMoves = useRef<Animation[]>([]);
  const backdropOf = () => stageRef.current?.querySelector<HTMLElement>(".viewer__backdrop") ?? null;

  const resetPull = () => {
    const from = pull.current?.backdrop ?? 1;
    pull.current = null;
    rootRef.current?.classList.remove("viewer--pulling");
    stopAll(springs);
    return from;
  };

  const pullMove = (drag: VerticalDrag) => {
    const frame = frameRef.current, stage = stageRef.current;
    if (!frame || !stage) return;
    if (!pull.current) {
      stopAll(springs);
      pull.current = { height: stage.clientHeight, backdrop: 1 };
      rootRef.current?.classList.add("viewer--pulling");
    }
    const look = pullLook(drag.dx, drag.dy, pull.current.height);
    pull.current.backdrop = look.backdrop;
    frame.style.transform = `translate(${look.x}px, ${look.y}px) scale(${look.scale})`;
    if (dimRef.current) dimRef.current.style.opacity = String(look.backdrop);
    const backdrop = backdropOf();
    if (backdrop) backdrop.style.opacity = String(BACKDROP_OPACITY * look.backdrop ** 3);
  };

  const clearPull = (animate: boolean) => {
    const from = resetPull(), frame = frameRef.current, dim = dimRef.current, backdrop = backdropOf(), duration = ms(SPRING_MS);
    if (frame) {
      const current = frame.style.transform;
      frame.style.transform = "";
      if (animate && current) springs.current.push(frame.animate([{ transform: current }, { transform: "none" }], { duration, easing: SPRING_EASING }));
    }
    if (dim) { dim.style.opacity = ""; if (animate) springs.current.push(dim.animate([{ opacity: from }, { opacity: 1 }], { duration })); }
    if (backdrop) { backdrop.style.opacity = ""; if (animate) springs.current.push(backdrop.animate([{ opacity: BACKDROP_OPACITY * from ** 3 }, { opacity: BACKDROP_OPACITY }], { duration })); }
  };

  const pullEnd = (drag: VerticalDrag) => {
    const frame = frameRef.current, state = pull.current;
    if (!frame || !state) return;
    if (decideRelease(drag.dy, drag.velocity, state.height) === "cancel") return clearPull(true);
    pull.current = null;
    void flyHome({ frame, resultId: latest.current.resultId, dimOpacity: state.backdrop, close: latest.current.close }).catch(() => clearPull(false));
  };

  const riseMove = (drag: VerticalDrag) => {
    if (!rising.current) {
      stopAll(sheetMoves);
      flushSync(() => latest.current.openSheet());
      const parts = sheetParts();
      if (!parts) return;
      rising.current = parts;
    }
    positionSheet(rising.current, sheetLift(drag.dy, rising.current.height), rising.current.height);
  };

  const riseEnd = (drag: VerticalDrag | null) => {
    const parts = rising.current;
    rising.current = null;
    if (!parts) return;
    const open = drag !== null && decideRelease(-drag.dy, -drag.velocity, parts.height) === "commit";
    void settleSheet(parts, sheetLift(drag?.dy ?? 0, parts.height), open, sheetMoves).then((settled) => { if (settled && !open) latest.current.closeSheet(); });
  };

  useEffect(() => {
    if (!sheetOpen) return;
    const parts = sheetParts();
    if (!parts) return;
    const { panel, overlay } = parts;
    let drag: { start: { x: number; y: number }; base: number; mode: "pending" | "drag" | "native"; samples: Sample[]; dy: number } | null = null;
    let caught = false;
    const follow = (base: number, dy: number) => base + (dy > 0 ? dy : dy / 4);

    const onStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      caught = sheetMoves.current.length > 0;
      const base = caught ? sheetY(panel) : 0;
      if (caught) { positionSheet(parts, base, panel.offsetHeight); stopAll(sheetMoves); }
      drag = e.touches.length === 1 && touch ? { start: { x: touch.clientX, y: touch.clientY }, base, mode: "pending", samples: [], dy: 0 } : null;
    };
    const onMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!drag || !touch || drag.mode === "native") return;
      const dy = touch.clientY - drag.start.y;
      if (drag.mode === "pending") {
        const axis = lockAxis(touch.clientX - drag.start.x, dy);
        if (!axis) return;
        drag.mode = axis === "down" && panel.scrollTop <= 0 ? "drag" : "native";
        if (drag.mode === "native") return;
      }
      e.preventDefault();
      drag.dy = dy;
      drag.samples.push({ at: touch.clientY, time: e.timeStamp });
      positionSheet(parts, follow(drag.base, dy), parts.height);
    };
    const onEnd = (e: TouchEvent) => {
      if (e.touches.length > 0) return;
      const current = drag, wasCaught = caught, height = panel.offsetHeight;
      caught = false;
      drag = null;
      if (current?.mode !== "drag") {
        if (wasCaught) void settleSheet({ panel, overlay, height }, current?.base ?? sheetY(panel), true, sheetMoves);
        return;
      }
      const touch = e.changedTouches[0];
      if (touch) current.samples.push({ at: touch.clientY, time: e.timeStamp });
      const y = follow(current.base, current.dy);
      const shut = e.type === "touchend" && decideRelease(y, releaseVelocity(current.samples), height) === "commit";
      void settleSheet({ panel, overlay, height }, y, !shut, sheetMoves).then((settled) => { if (settled && shut) latest.current.closeSheet(); });
    };

    panel.addEventListener("touchstart", onStart, { passive: true });
    panel.addEventListener("touchmove", onMove, { passive: false });
    panel.addEventListener("touchend", onEnd);
    panel.addEventListener("touchcancel", onEnd);
    return () => {
      panel.removeEventListener("touchstart", onStart); panel.removeEventListener("touchmove", onMove);
      panel.removeEventListener("touchend", onEnd); panel.removeEventListener("touchcancel", onEnd);
    };
  }, [sheetOpen]);

  return (phase: DragPhase, drag: VerticalDrag) => {
    if (drag.axis === "down") {
      if (phase === "move") pullMove(drag); else if (phase === "end") pullEnd(drag); else clearPull(phase !== "abort");
    } else if (phase === "move") riseMove(drag);
    else riseEnd(phase === "end" ? drag : null);
  };
}
