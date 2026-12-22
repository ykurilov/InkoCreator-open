import { useEffect, useRef, useState, type RefObject } from "react";
import { DOUBLE_TAP_MS, IDENTITY, TAP_MAX_MOVE_PX, TAP_MAX_MS, clampView, doubleTapView, isDoubleTap, isTap, isZoomed, panView, pinchView, type Point, type ZoomView } from "./zoom";
import { lockAxis, releaseVelocity, type Axis, type Sample } from "./swipe";

const VIDEO_CONTROLS_PX = 56, CLICK_AFTER_TOUCH_MS = 700;
type Gesture =
  | { kind: "single"; start: Point; time: number }
  | { kind: "drag"; axis: Axis; start: Point; samples: Sample[] }
  | { kind: "pan"; start: Point; time: number; view: ZoomView; moved: boolean }
  | { kind: "pinch"; from: [Point, Point]; view: ZoomView }
  | { kind: "ignore" };

export type VerticalDrag = { axis: "down" | "up"; dx: number; dy: number; velocity: number };
export type HorizontalDrag = { axis: "horizontal"; dx: number; dy: number; velocity: number };
export type StageDrag = VerticalDrag | HorizontalDrag;
export type DragPhase = "move" | "end" | "cancel" | "abort";

type Options = {
  stageRef: RefObject<HTMLElement | null>; frameRef: RefObject<HTMLElement | null>;
  zoomable: boolean; resetKey: string; onTap: () => void; onDrag: (phase: DragPhase, drag: StageDrag) => void;
};

export function useStageGestures({ stageRef, frameRef, zoomable, resetKey, onTap, onDrag }: Options) {
  const [zoomed, setZoomed] = useState(false);
  const view = useRef<ZoomView>(IDENTITY);
  const latest = useRef({ zoomable, onTap, onDrag });
  latest.current = { zoomable, onTap, onDrag };
  const cancelTap = useRef(() => {});

  useEffect(() => {
    cancelTap.current();
    view.current = IDENTITY;
    setZoomed(false);
    if (frameRef.current) frameRef.current.style.transform = "";
  }, [resetKey, frameRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let gesture: Gesture | null = null;
    let lastTap: { at: Point; time: number } | null = null;
    let tapTimer: ReturnType<typeof setTimeout> | undefined;
    let lastTouch = 0;
    const forgetTap = () => { clearTimeout(tapTimer); lastTap = null; };
    cancelTap.current = forgetTap;

    const local = (touch: Touch): Point => {
      const r = frameRef.current?.getBoundingClientRect();
      return { x: touch.clientX - (r ? r.left + r.width / 2 - view.current.x : 0), y: touch.clientY - (r ? r.top + r.height / 2 - view.current.y : 0) };
    };
    const apply = (next: ZoomView) => {
      const frame = frameRef.current;
      if (!frame) return;
      const fr = frame.getBoundingClientRect(), sr = stage.getBoundingClientRect();
      const clamped = clampView(next, { width: fr.width / view.current.scale, height: fr.height / view.current.scale }, { width: sr.width, height: sr.height });
      view.current = clamped;
      frame.style.transform = isZoomed(clamped) ? `translate(${clamped.x}px, ${clamped.y}px) scale(${clamped.scale})` : "";
    };
    const settle = () => setZoomed(isZoomed(view.current));
    const tap = (at: Point, time: number) => {
      if (!latest.current.zoomable) return latest.current.onTap();
      if (isDoubleTap(lastTap, at, time)) { forgetTap(); apply(doubleTapView(view.current, at)); return settle(); }
      lastTap = { at, time };
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => { lastTap = null; latest.current.onTap(); }, DOUBLE_TAP_MS);
    };
    const dragOf = (cur: Extract<Gesture, { kind: "drag" }>, touch: Touch, velocity = 0) =>
      ({ axis: cur.axis, dx: touch.clientX - cur.start.x, dy: touch.clientY - cur.start.y, velocity }) as StageDrag;
    const along = (axis: Axis, touch: Touch) => (axis === "horizontal" ? touch.clientX : touch.clientY);

    const onStart = (e: TouchEvent) => {
      lastTouch = Date.now();
      const [a, b] = [e.touches[0], e.touches[1]];
      if (e.touches.length >= 2) latest.current.onDrag("abort", { axis: gesture?.kind === "drag" ? gesture.axis : "down", dx: 0, dy: 0, velocity: 0 });
      if (e.touches.length >= 2 && a && b) {
        e.preventDefault();
        if (!latest.current.zoomable) return void (gesture = { kind: "ignore" });
        forgetTap();
        return void (gesture = { kind: "pinch", from: [local(a), local(b)], view: view.current });
      }
      if (!a) return;
      const video = (e.target as Element | null)?.closest?.("video");
      if (video && a.clientY > video.getBoundingClientRect().bottom - VIDEO_CONTROLS_PX) return void (gesture = { kind: "ignore" });
      const start = { x: a.clientX, y: a.clientY };
      gesture = isZoomed(view.current)
        ? { kind: "pan", start, time: e.timeStamp, view: view.current, moved: false }
        : { kind: "single", start, time: e.timeStamp };
    };

    const onMove = (e: TouchEvent) => {
      if (!gesture) return;
      const [a, b] = [e.touches[0], e.touches[1]];
      if (gesture.kind === "pinch" && a && b) { e.preventDefault(); apply(pinchView(gesture.view, gesture.from, [local(a), local(b)])); }
      else if (gesture.kind === "pan" && a) {
        e.preventDefault();
        const dx = a.clientX - gesture.start.x, dy = a.clientY - gesture.start.y;
        if (Math.abs(dx) > TAP_MAX_MOVE_PX || Math.abs(dy) > TAP_MAX_MOVE_PX) gesture.moved = true;
        apply(panView(gesture.view, dx, dy));
      } else if (gesture.kind === "single" && a) {
        const axis = lockAxis(a.clientX - gesture.start.x, a.clientY - gesture.start.y);
        if (axis) { forgetTap(); gesture = { kind: "drag", axis, start: gesture.start, samples: [] }; }
      }
      if (gesture.kind === "drag" && a) {
        e.preventDefault();
        gesture.samples.push({ at: along(gesture.axis, a), time: e.timeStamp });
        latest.current.onDrag("move", dragOf(gesture, a));
      } else if (gesture.kind === "ignore" && e.touches.length >= 2) e.preventDefault();
    };

    const onEnd = (e: TouchEvent) => {
      lastTouch = Date.now();
      const cur = gesture;
      if (!cur) return;
      const touch = e.changedTouches[0];
      if (cur.kind === "pinch") {
        const rest = e.touches[0];
        gesture = rest && isZoomed(view.current)
          ? { kind: "pan", start: { x: rest.clientX, y: rest.clientY }, time: e.timeStamp, view: view.current, moved: true }
          : e.touches.length > 0 ? { kind: "ignore" } : null;
        return settle();
      }
      if (e.touches.length > 0) return;
      gesture = null;
      if (!touch || cur.kind === "ignore") return;
      if (cur.kind === "drag") {
        cur.samples.push({ at: along(cur.axis, touch), time: e.timeStamp });
        return latest.current.onDrag("end", dragOf(cur, touch, releaseVelocity(cur.samples)));
      }
      if (cur.kind === "pan") { settle(); if (!cur.moved && e.timeStamp - cur.time <= TAP_MAX_MS) tap(local(touch), e.timeStamp); return; }
      if (isTap(touch.clientX - cur.start.x, touch.clientY - cur.start.y, e.timeStamp - cur.time) && !(e.target as Element | null)?.closest?.("video")) tap(local(touch), e.timeStamp);
    };

    const onCancel = () => {
      if (gesture?.kind === "drag") latest.current.onDrag("cancel", { axis: gesture.axis, dx: 0, dy: 0, velocity: 0 } as StageDrag);
      gesture = null;
      settle();
    };
    const onClick = (e: MouseEvent) => {
      if (Date.now() - lastTouch >= CLICK_AFTER_TOUCH_MS && !(e.target as Element | null)?.closest?.("video, button, a")) latest.current.onTap();
    };
    const stopGesture = (e: Event) => e.preventDefault();

    stage.addEventListener("touchstart", onStart, { passive: false });
    stage.addEventListener("touchmove", onMove, { passive: false });
    stage.addEventListener("touchend", onEnd);
    stage.addEventListener("touchcancel", onCancel);
    stage.addEventListener("click", onClick);
    stage.addEventListener("gesturestart", stopGesture);
    stage.addEventListener("gesturechange", stopGesture);
    return () => {
      forgetTap();
      cancelTap.current = () => {};
      stage.removeEventListener("touchstart", onStart); stage.removeEventListener("touchmove", onMove);
      stage.removeEventListener("touchend", onEnd); stage.removeEventListener("touchcancel", onCancel);
      stage.removeEventListener("click", onClick); stage.removeEventListener("gesturestart", stopGesture);
      stage.removeEventListener("gesturechange", stopGesture);
    };
  }, [stageRef, frameRef]);

  return { zoomed };
}
