export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type ZoomView = { scale: number; x: number; y: number };

export const IDENTITY: ZoomView = { scale: 1, x: 0, y: 0 };
export const MAX_SCALE = 4;
export const DOUBLE_TAP_SCALE = 2.5;
export const TAP_MAX_MOVE_PX = 10;
export const TAP_MAX_MS = 300;
export const DOUBLE_TAP_MS = 280;
export const DOUBLE_TAP_MAX_DISTANCE_PX = 40;
const ZOOM_EPSILON = 0.01;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export const isZoomed = (view: ZoomView) => view.scale > 1 + ZOOM_EPSILON;

export function clampView(view: ZoomView, frame: Size, stage: Size): ZoomView {
  const scale = clamp(view.scale, 1, MAX_SCALE);
  if (scale <= 1 + ZOOM_EPSILON) return IDENTITY;
  const limitX = Math.max(0, (frame.width * scale - stage.width) / 2);
  const limitY = Math.max(0, (frame.height * scale - stage.height) / 2);
  return { scale, x: limitX ? clamp(view.x, -limitX, limitX) : 0, y: limitY ? clamp(view.y, -limitY, limitY) : 0 };
}

export function pinchView(start: ZoomView, from: [Point, Point], to: [Point, Point]): ZoomView {
  const startDistance = distance(from[0], from[1]);
  if (startDistance === 0) return start;
  const scale = clamp((start.scale * distance(to[0], to[1])) / startDistance, 1, MAX_SCALE);
  const m0 = midpoint(from[0], from[1]);
  const m1 = midpoint(to[0], to[1]);
  const ratio = scale / start.scale;
  return { scale, x: m1.x - ratio * (m0.x - start.x), y: m1.y - ratio * (m0.y - start.y) };
}

export const panView = (start: ZoomView, dx: number, dy: number): ZoomView => ({ ...start, x: start.x + dx, y: start.y + dy });

export const doubleTapView = (view: ZoomView, at: Point): ZoomView =>
  isZoomed(view) ? IDENTITY : { scale: DOUBLE_TAP_SCALE, x: at.x * (1 - DOUBLE_TAP_SCALE), y: at.y * (1 - DOUBLE_TAP_SCALE) };

export const isTap = (dx: number, dy: number, ms: number) =>
  Math.abs(dx) <= TAP_MAX_MOVE_PX && Math.abs(dy) <= TAP_MAX_MOVE_PX && ms <= TAP_MAX_MS;

export const isDoubleTap = (previous: { at: Point; time: number } | null, at: Point, time: number) =>
  previous !== null && time - previous.time <= DOUBLE_TAP_MS && distance(previous.at, at) <= DOUBLE_TAP_MAX_DISTANCE_PX;
