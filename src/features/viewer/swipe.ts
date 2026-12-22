import { TAP_MAX_MOVE_PX } from "./zoom";

export type Axis = "horizontal" | "down" | "up";
export type Rect = { left: number; top: number; width: number; height: number };
export type Sample = { at: number; time: number };
export type PullLook = { x: number; y: number; scale: number; backdrop: number };
export type Turn = "prev" | "next" | "stay";
export type Fly = { x: number; y: number; scale: number; insetX: number; insetY: number; radius: number };

export const PAGE_GAP_PX = 20;

const VELOCITY_WINDOW_MS = 100;
const COMMIT_PX = 110;
const FLICK_PX_PER_MS = 0.5;
const FLICK_MIN_PX = 24;
const MIN_PULL_SCALE = 0.5;
const RESISTANCE = 0.25;
const EDGE_STIFFNESS = 0.55;
const TURN_MS = 320;
const TURN_MIN_MS = 160;
const TURN_EASING_SLOPE = 4;

export function lockAxis(dx: number, dy: number): Axis | null {
  if (Math.abs(dx) <= TAP_MAX_MOVE_PX && Math.abs(dy) <= TAP_MAX_MOVE_PX) return null;
  return Math.abs(dx) > Math.abs(dy) ? "horizontal" : dy > 0 ? "down" : "up";
}

export function releaseVelocity(samples: Sample[]): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  const first = samples.find((sample) => last.time - sample.time <= VELOCITY_WINDOW_MS)!;
  const ms = last.time - first.time;
  return ms > 0 ? (last.at - first.at) / ms : 0;
}

export function decideRelease(distance: number, velocity: number, size: number): "commit" | "cancel" {
  if (velocity >= FLICK_PX_PER_MS && distance >= FLICK_MIN_PX) return "commit";
  if (velocity <= -FLICK_PX_PER_MS) return "cancel";
  return distance >= Math.min(COMMIT_PX, size / 3) ? "commit" : "cancel";
}

export function pullLook(dx: number, dy: number, height: number): PullLook {
  if (dy <= 0) return { x: dx, y: dy * RESISTANCE, scale: 1, backdrop: 1 };
  const progress = Math.min(1, dy / height);
  return { x: dx, y: dy, scale: Math.max(MIN_PULL_SCALE, 1 - progress * 0.6), backdrop: Math.max(0, 1 - progress * 2.5) };
}

export function sheetLift(dy: number, height: number): number {
  const lift = height + Math.min(0, dy);
  return lift >= 0 ? lift : lift * RESISTANCE;
}

const rubberBand = (distance: number, size: number) =>
  Math.sign(distance) * (1 - 1 / ((Math.abs(distance) * EDGE_STIFFNESS) / size + 1)) * size;

export function stripOffset(raw: number, width: number, hasPrev: boolean, hasNext: boolean): number {
  const page = width + PAGE_GAP_PX;
  if (raw > 0) return hasPrev ? Math.min(raw, page) : rubberBand(raw, width);
  if (raw < 0) return hasNext ? Math.max(raw, -page) : rubberBand(raw, width);
  return 0;
}

export function decideTurn(offset: number, velocity: number, width: number, hasPrev: boolean, hasNext: boolean): Turn {
  if (offset < 0) return hasNext && decideRelease(-offset, -velocity, width) === "commit" ? "next" : "stay";
  if (offset > 0) return hasPrev && decideRelease(offset, velocity, width) === "commit" ? "prev" : "stay";
  return "stay";
}

export function turnDuration(distance: number, speed: number): number {
  const fitted = speed > 0 ? (TURN_EASING_SLOPE * Math.abs(distance)) / speed : TURN_MS;
  return Math.min(TURN_MS, Math.max(TURN_MIN_MS, fitted));
}

export function flyToCard(from: Rect, card: Rect, cardRadius: number): Fly {
  const scale = Math.max(card.width / from.width, card.height / from.height);
  return {
    x: card.left + card.width / 2 - (from.left + from.width / 2),
    y: card.top + card.height / 2 - (from.top + from.height / 2),
    scale,
    insetX: Math.max(0, (from.width - card.width / scale) / 2),
    insetY: Math.max(0, (from.height - card.height / scale) / 2),
    radius: cardRadius / scale,
  };
}
