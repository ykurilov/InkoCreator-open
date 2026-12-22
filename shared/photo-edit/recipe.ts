import {
  AI_AREAS, BRUSH_SIZE, CURVE_CHANNELS, CURVE_MAX_POINTS, GLOBAL_CONTROLS, GRADING_CONTROLS,
  GRADING_WHEELS, HUES, LOCAL_CONTROLS, MAX_MASKS, MAX_MASK_PARTS, MAX_STROKE_POINTS, MAX_STROKES,
  MIXER_CHANNELS, WHEEL_CHANNELS,
  type AiArea, type ControlSpec, type CurveChannel, type GlobalControlId, type GradingControlId,
  type GradingWheelId, type HueId, type LocalControlId, type MixerChannelId, type WheelChannelId,
} from "./controls.ts";
import { normalizeAnnotations, type Annotation } from "./annotations.ts";
import { clamp } from "./layers.ts";
import { LOOK_IDS, type LookId } from "./look-list.ts";

// Рецепт правки: общие ползунки, кривые, цвет по оттенкам, тонирование, выделения и пометки.
// Нормальный рецепт хранит только изменённые значения; координаты выделений — доли 0–1.

export type Adjustments = Partial<Record<GlobalControlId, number>>;
export type LocalAdjustments = Partial<Record<LocalControlId, number>>;
export type CurvePoint = [number, number];
export type Curves = Partial<Record<CurveChannel, CurvePoint[]>>;
export type Mixer = Partial<Record<HueId, Partial<Record<MixerChannelId, number>>>>;
export type Wheel = Partial<Record<WheelChannelId, number>>;
export type Grading = Partial<Record<GradingWheelId, Wheel>> & Partial<Record<GradingControlId, number>>;

export type Point = { x: number; y: number };
export type BrushStroke = { points: number[]; size: number; feather: number; flow: number; erase?: boolean };

export type MaskShape =
  | { kind: "ai"; area: AiArea; maskId: string }
  | { kind: "brush"; strokes: BrushStroke[] }
  | { kind: "linear"; from: Point; to: Point }
  | { kind: "radial"; center: Point; rx: number; ry: number; angle: number; feather: number; inside: boolean };
export type MaskPart = MaskShape & { op: "add" | "subtract" | "intersect" };

export type Mask = {
  id: string;
  name?: string;
  invert?: boolean;
  amount?: number;
  local: LocalAdjustments;
  parts: MaskPart[];
};

export type EditRecipe = {
  v: 2;
  look?: { id: LookId; amount: number };
  global?: Adjustments;
  curve?: Curves;
  mixer?: Mixer;
  grading?: Grading;
  masks?: Mask[];
  annotations?: Annotation[];
};

export const EMPTY_RECIPE: EditRecipe = { v: 2 };

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const share = (value: number, min = 0, max = 1) => Math.round(clamp(value, min, max) * 10_000) / 10_000;
const nonEmpty = <T extends Record<string, unknown>>(obj: T): T | undefined => (Object.keys(obj).length ? obj : undefined);

function controlValues<Id extends string>(controls: readonly ControlSpec[], input: unknown): Partial<Record<Id, number>> | undefined {
  if (!input || typeof input !== "object") return undefined;
  const values = input as Record<string, unknown>;
  const out: Partial<Record<string, number>> = {};
  for (const c of controls) {
    const value = values[c.id];
    if (!isNumber(value)) continue;
    const normal = clamp(Math.round(value), c.min, c.max) || 0;
    if (normal !== c.neutral) out[c.id] = normal;
  }
  return nonEmpty(out) as Partial<Record<Id, number>> | undefined;
}

export function normalizeCurve(input: unknown): CurvePoint[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const byInput = new Map<number, number>();
  for (const pt of input) {
    if (!Array.isArray(pt) || !isNumber(pt[0]) || !isNumber(pt[1])) continue;
    byInput.set(clamp(Math.round(pt[0]), 0, 255), clamp(Math.round(pt[1]), 0, 255));
  }
  const points = [...byInput.entries()].sort((a, b) => a[0] - b[0]).slice(0, CURVE_MAX_POINTS) as CurvePoint[];
  if (points.length < 2) return undefined;
  return points.every(([x, y]) => x === y) && points[0]![0] === 0 && points.at(-1)![0] === 255 ? undefined : points;
}

function normalizeGrading(input: unknown): Grading | undefined {
  if (!input || typeof input !== "object") return undefined;
  const source = input as Record<string, unknown>;
  const out: Grading = {};
  let toned = false;
  for (const wheel of GRADING_WHEELS) {
    const values = controlValues<WheelChannelId>(WHEEL_CHANNELS, source[wheel.id]);
    if (values && !values.sat) delete values.hue;
    if (values && Object.keys(values).length) {
      out[wheel.id] = values;
      toned = true;
    }
  }
  if (!toned) return undefined;
  return Object.assign(out, controlValues<GradingControlId>(GRADING_CONTROLS, source) ?? {});
}

const normalizePoint = (input: unknown): Point | null => {
  if (!input || typeof input !== "object") return null;
  const { x, y } = input as Record<string, unknown>;
  return isNumber(x) && isNumber(y) ? { x: share(x, -1, 2), y: share(y, -1, 2) } : null;
};

function normalizeStroke(input: unknown): BrushStroke | null {
  if (!input || typeof input !== "object") return null;
  const stroke = input as Record<string, unknown>;
  if (!Array.isArray(stroke.points) || !isNumber(stroke.size)) return null;
  const flat = stroke.points.filter(isNumber);
  const points = flat.slice(0, Math.min(flat.length - (flat.length % 2), MAX_STROKE_POINTS * 2)).map((v) => share(v));
  if (points.length < 2) return null;
  const level = (v: unknown, fallback: number) => (isNumber(v) ? clamp(Math.round(v), 0, 100) : fallback);
  const flow = level(stroke.flow, 100);
  if (flow === 0) return null;
  return {
    points,
    size: share(stroke.size, BRUSH_SIZE.min, BRUSH_SIZE.max),
    feather: level(stroke.feather, 50),
    flow,
    ...(stroke.erase === true ? { erase: true } : {}),
  };
}

const AI_AREA_IDS: readonly string[] = AI_AREAS.map((a) => a.id);
const OPS: readonly string[] = ["add", "subtract", "intersect"];

function normalizePart(input: unknown): MaskPart | null {
  if (!input || typeof input !== "object") return null;
  const part = input as Record<string, unknown>;
  const op = OPS.includes(part.op as string) ? (part.op as MaskPart["op"]) : "add";
  switch (part.kind) {
    case "ai":
      return AI_AREA_IDS.includes(part.area as string) && typeof part.maskId === "string" && part.maskId
        ? { op, kind: "ai", area: part.area as AiArea, maskId: part.maskId }
        : null;
    case "brush": {
      const strokes = Array.isArray(part.strokes) ? part.strokes.slice(0, MAX_STROKES).map(normalizeStroke).filter((s): s is BrushStroke => s !== null) : [];
      return strokes.length ? { op, kind: "brush", strokes } : null;
    }
    case "linear": {
      const from = normalizePoint(part.from);
      const to = normalizePoint(part.to);
      return !from || !to || (from.x === to.x && from.y === to.y) ? null : { op, kind: "linear", from, to };
    }
    case "radial": {
      const center = normalizePoint(part.center);
      if (!center || !isNumber(part.rx) || !isNumber(part.ry)) return null;
      const rx = share(part.rx, 0, 2);
      const ry = share(part.ry, 0, 2);
      if (rx === 0 || ry === 0) return null;
      const angle = isNumber(part.angle) ? ((((Math.round(part.angle) + 180) % 360) + 360) % 360) - 180 : 0;
      const feather = isNumber(part.feather) ? clamp(Math.round(part.feather), 0, 100) : 50;
      return { op, kind: "radial", center, rx, ry, angle, feather, inside: part.inside !== false };
    }
    default:
      return null;
  }
}

function normalizeMask(input: unknown, index: number): Mask | null {
  if (!input || typeof input !== "object") return null;
  const mask = input as Record<string, unknown>;
  const local = controlValues<LocalControlId>(LOCAL_CONTROLS, mask.local);
  const parts = Array.isArray(mask.parts) ? mask.parts.slice(0, MAX_MASK_PARTS).map(normalizePart).filter((p): p is MaskPart => p !== null) : [];
  const amount = isNumber(mask.amount) ? clamp(Math.round(mask.amount), 0, 100) : 100;
  if (!local || !parts.length || amount === 0) return null;
  const id = typeof mask.id === "string" && mask.id ? mask.id.slice(0, 40) : `mask-${index + 1}`;
  const name = typeof mask.name === "string" && mask.name.trim() ? mask.name.trim().slice(0, 60) : undefined;
  return { id, ...(name ? { name } : {}), ...(mask.invert === true ? { invert: true } : {}), ...(amount !== 100 ? { amount } : {}), local, parts };
}

export function normalizeRecipe(input: unknown): EditRecipe {
  if (!input || typeof input !== "object") return { ...EMPTY_RECIPE };
  const source = input as Record<string, unknown>;
  const out: EditRecipe = { v: 2 };
  const look = source.look as Record<string, unknown> | undefined;
  if (look && (LOOK_IDS as readonly unknown[]).includes(look.id) && isNumber(look.amount)) {
    const amount = clamp(Math.round(look.amount), 0, 100);
    if (amount > 0) out.look = { id: look.id as LookId, amount };
  }
  const global = controlValues<GlobalControlId>(GLOBAL_CONTROLS, source.global);
  if (global) out.global = global;
  if (source.curve && typeof source.curve === "object") {
    const curve: Curves = {};
    for (const ch of CURVE_CHANNELS) {
      const c = normalizeCurve((source.curve as Record<string, unknown>)[ch]);
      if (c) curve[ch] = c;
    }
    if (nonEmpty(curve)) out.curve = curve;
  }
  if (source.mixer && typeof source.mixer === "object") {
    const mixer: Mixer = {};
    for (const hue of HUES) {
      const v = controlValues<MixerChannelId>(MIXER_CHANNELS, (source.mixer as Record<string, unknown>)[hue.id]);
      if (v) mixer[hue.id] = v;
    }
    if (nonEmpty(mixer)) out.mixer = mixer;
  }
  const grading = normalizeGrading(source.grading);
  if (grading) out.grading = grading;
  if (Array.isArray(source.masks)) {
    const masks = source.masks.map(normalizeMask).filter((m): m is Mask => m !== null).slice(0, MAX_MASKS);
    const seen = new Set<string>();
    for (const [index, mask] of masks.entries()) {
      if (seen.has(mask.id)) {
        let n = index + 1;
        let next = `mask-${n}`;
        while (seen.has(next)) {
          n++;
          next = `mask-${n}`;
        }
        mask.id = next;
      }
      seen.add(mask.id);
    }
    if (masks.length) out.masks = masks;
  }
  const annotations = normalizeAnnotations(source.annotations);
  if (annotations) out.annotations = annotations;
  return out;
}

export const isNeutralRecipe = (r: EditRecipe) => !r.global && !r.curve && !r.mixer && !r.grading && !r.masks && !r.annotations;

export function pixelRecipeOf(recipe: EditRecipe): EditRecipe {
  const { annotations: _annotations, ...pixels } = recipe;
  return pixels;
}

export const aiMaskIdsOf = (recipe: EditRecipe): string[] => [
  ...new Set((recipe.masks ?? []).flatMap((m) => m.parts.flatMap((p) => (p.kind === "ai" ? [p.maskId] : [])))),
];
