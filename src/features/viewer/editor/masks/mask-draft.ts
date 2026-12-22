import { AI_AREAS, LOCAL_CONTROLS, maskAreaOf, MAX_MASK_PARTS, MAX_MASKS, MAX_STROKE_POINTS, MAX_STROKES, type AiArea, type LocalControlId } from "@shared/photo-edit/controls";
import type { MaskArea } from "@shared/api/image-masks";
import type { BrushStroke, EditRecipe, Mask, MaskPart, MaskShape, Point } from "@shared/photo-edit/recipe";

export type MaskKind = AiArea | "brush" | "linear" | "radial";
export type MaskOp = MaskPart["op"];
export type AreaMaskIds = Partial<Record<MaskArea, string>>;

export const KIND_LABEL: Record<MaskKind, string> = {
  ...(Object.fromEntries(AI_AREAS.map((area) => [area.id, area.label])) as Record<AiArea, string>),
  brush: "Кисть",
  linear: "Градиент",
  radial: "Круглый градиент",
};

export function shapeOf(kind: MaskKind, areas: AreaMaskIds = {}): MaskShape {
  if (kind === "brush") return { kind: "brush", strokes: [] };
  if (kind === "linear") return { kind: "linear", from: { x: 0.5, y: 0.15 }, to: { x: 0.5, y: 0.55 } };
  if (kind === "radial") return { kind: "radial", center: { x: 0.5, y: 0.5 }, rx: 0.25, ry: 0.25, angle: 0, feather: 50, inside: true };
  return { kind: "ai", area: kind, maskId: areas[maskAreaOf(kind)] ?? "" };
}

export const kindOf = (part: MaskShape): MaskKind => (part.kind === "ai" ? part.area : part.kind);
export const partLabel = (part: MaskShape) => KIND_LABEL[kindOf(part)];
export const maskLabel = (mask: Mask) => mask.name ?? partLabel(mask.parts[0] ?? shapeOf("brush"));

const masksOf = (recipe: EditRecipe) => recipe.masks ?? [];
const withMasks = (recipe: EditRecipe, masks: Mask[]): EditRecipe => {
  const next: EditRecipe = { ...recipe, masks };
  if (!masks.length) delete next.masks;
  return next;
};
const mapMask = (recipe: EditRecipe, id: string, change: (mask: Mask) => Mask | null): EditRecipe =>
  withMasks(recipe, masksOf(recipe).flatMap((mask) => (mask.id === id ? (change(mask) ?? []) : [mask])));

export function addMask(recipe: EditRecipe, shape: MaskShape): { recipe: EditRecipe; id: string } | null {
  const masks = masksOf(recipe);
  if (masks.length >= MAX_MASKS) return null;
  const taken = new Set(masks.map((mask) => mask.id));
  let n = masks.length + 1;
  while (taken.has(`m${n}`)) n += 1;
  const id = `m${n}`;
  const base = partLabel(shape);
  const names = new Set(masks.map(maskLabel));
  let name = base;
  for (let k = 2; names.has(name); k += 1) name = `${base} ${k}`;
  return { recipe: withMasks(recipe, [...masks, { id, name, local: {}, parts: [{ op: "add", ...shape } as MaskPart] }]), id };
}

export const removeMask = (recipe: EditRecipe, id: string) => mapMask(recipe, id, () => null);

export function setMaskLocal(recipe: EditRecipe, id: string, control: LocalControlId, value: number): EditRecipe {
  const spec = LOCAL_CONTROLS.find((c) => c.id === control)!;
  const next = Math.min(spec.max, Math.max(spec.min, Math.round(value)));
  return mapMask(recipe, id, (mask) => {
    const local = { ...mask.local };
    if (next === spec.neutral) delete local[control];
    else local[control] = next;
    return { ...mask, local };
  });
}

export const setMaskAmount = (recipe: EditRecipe, id: string, amount: number) =>
  mapMask(recipe, id, (mask) => ({ ...mask, amount: Math.min(100, Math.max(0, Math.round(amount))) }));

export const toggleInvert = (recipe: EditRecipe, id: string) =>
  mapMask(recipe, id, ({ invert, ...mask }) => (invert ? mask : { ...mask, invert: true }));

export function addPart(recipe: EditRecipe, id: string, shape: MaskShape, op: MaskOp): { recipe: EditRecipe; index: number } | null {
  const mask = masksOf(recipe).find((m) => m.id === id);
  if (!mask || mask.parts.length >= MAX_MASK_PARTS) return null;
  return { recipe: mapMask(recipe, id, (m) => ({ ...m, parts: [...m.parts, { op, ...shape } as MaskPart] })), index: mask.parts.length };
}

export const updatePart = (recipe: EditRecipe, id: string, index: number, shape: MaskShape) =>
  mapMask(recipe, id, (mask) => ({ ...mask, parts: mask.parts.map((part, i) => (i === index ? ({ op: part.op, ...shape } as MaskPart) : part)) }));

export const removePart = (recipe: EditRecipe, id: string, index: number) =>
  mapMask(recipe, id, (mask) => (mask.parts.length <= 1 ? null : { ...mask, parts: mask.parts.filter((_, i) => i !== index) }));

export const appendStroke = (recipe: EditRecipe, id: string, index: number, stroke: BrushStroke) =>
  mapMask(recipe, id, (mask) => ({
    ...mask,
    parts: mask.parts.map((part, i) => (i === index && part.kind === "brush" && part.strokes.length < MAX_STROKES ? { ...part, strokes: [...part.strokes, stroke] } : part)),
  }));

export function extendStroke(stroke: BrushStroke, point: Point, aspect: number): BrushStroke {
  const n = stroke.points.length;
  if (n / 2 >= MAX_STROKE_POINTS) return stroke;
  const dx = (point.x - stroke.points[n - 2]!) * (aspect >= 1 ? 1 : aspect);
  const dy = (point.y - stroke.points[n - 1]!) * (aspect >= 1 ? 1 / aspect : 1);
  return Math.hypot(dx, dy) < stroke.size * 0.25 ? stroke : { ...stroke, points: [...stroke.points, point.x, point.y] };
}

const drawable = (part: MaskPart) => (part.kind === "brush" ? part.strokes.length > 0 : part.kind === "ai" ? !!part.maskId : true);

export const previewMasks = (recipe: EditRecipe): Mask[] =>
  masksOf(recipe).flatMap((mask) => {
    const parts = mask.parts.filter(drawable);
    return parts.length ? [parts.length === mask.parts.length ? mask : { ...mask, parts }] : [];
  });

export const waitingAreas = (mask: Mask): MaskArea[] => [
  ...new Set(mask.parts.flatMap((part) => (part.kind === "ai" && !part.maskId ? [maskAreaOf(part.area)] : []))),
];

export const hasWaitingAreas = (
  recipe: EditRecipe,
  states?: Partial<Record<MaskArea, { status: string }>>,
): boolean =>
  masksOf(recipe).some((mask) =>
    waitingAreas(mask).some((area) => {
      const status = states?.[area]?.status;
      return status !== "error" && status !== "empty";
    }),
  );

export function fillAreaIds(recipe: EditRecipe, ids: AreaMaskIds): EditRecipe {
  let changed = false;
  const masks = masksOf(recipe).map((mask) => {
    if (!waitingAreas(mask).some((area) => ids[area])) return mask;
    changed = true;
    return { ...mask, parts: mask.parts.map((part) => (part.kind === "ai" && !part.maskId && ids[maskAreaOf(part.area)] ? { ...part, maskId: ids[maskAreaOf(part.area)]! } : part)) };
  });
  return changed ? withMasks(recipe, masks) : recipe;
}

export const usedAreas = (recipe: EditRecipe): MaskArea[] => [
  ...new Set(masksOf(recipe).flatMap((mask) => mask.parts.flatMap((part) => (part.kind === "ai" ? [maskAreaOf(part.area)] : [])))),
];
