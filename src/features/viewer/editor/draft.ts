import type { FeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { isWholeImage, type CropFrame, type CropSize } from "@shared/crop";
import {
  GLOBAL_CONTROLS, GRADING_CONTROLS, WHEEL_CHANNELS, type CurveChannel, type GlobalControlId,
  type GradingControlId, type GradingWheelId, type HueId, type MixerChannelId, type SectionId,
} from "@shared/photo-edit/controls";
import type { LookId } from "@shared/photo-edit/look-list";
import { lookRecipe } from "@shared/photo-edit/looks";
import { isNeutralRecipe, normalizeRecipe, type CurvePoint, type EditRecipe, type Wheel } from "@shared/photo-edit/recipe";
import { initialFrame, pixelFrame } from "../crop-frame";

export type EditorDraft = { frame: CropFrame; recipe: EditRecipe };
export type ImageEdit = { frame?: CropFrame; recipe?: EditRecipe };
export type ChangedSections = Record<"looks" | SectionId | "masks" | "notes" | "crop", boolean>;
export type Resume = { item: FeedItem; recipe?: EditRecipe; frame?: CropFrame };

type Sized = Pick<FeedItem, "width" | "height">;
const sizeOf = (item: Sized): CropSize => ({ width: item.width, height: item.height });
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const SECTION_OF = new Map<string, SectionId>(GLOBAL_CONTROLS.map((c) => [c.id, c.section]));
const controlOf = (id: GlobalControlId) => GLOBAL_CONTROLS.find((c) => c.id === id)!;

export const startDraft = (item: Sized, resume?: Resume | null): EditorDraft => ({
  frame: resume?.frame ?? initialFrame(sizeOf(item), null),
  recipe: resume?.recipe ? normalizeRecipe(resume.recipe) : { v: 2 },
});

export function editOf(item: Sized, draft: EditorDraft): ImageEdit | null {
  const frame = pixelFrame(draft.frame, sizeOf(item));
  if (!frame) return null;
  const edit: ImageEdit = {};
  if (!isWholeImage(frame, sizeOf(item))) edit.frame = frame;
  const recipe = normalizeRecipe(draft.recipe);
  if (!isNeutralRecipe(recipe)) edit.recipe = recipe;
  return edit;
}

const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );

export const hasUnsavedEdit = (item: Sized, start: EditorDraft, draft: EditorDraft): boolean =>
  stableJson(editOf(item, start)) !== stableJson(editOf(item, draft));

export function changedSections(item: Sized, draft: EditorDraft): ChangedSections {
  const frame = pixelFrame(draft.frame, sizeOf(item));
  const recipe = normalizeRecipe(draft.recipe);
  const out: ChangedSections = {
    looks: !!recipe.look,
    light: !!recipe.curve,
    color: !!recipe.mixer || !!recipe.grading,
    detail: false,
    effects: false,
    masks: !!recipe.masks,
    notes: !!recipe.annotations,
    crop: !frame || !isWholeImage(frame, sizeOf(item)),
  };
  for (const id of Object.keys(recipe.global ?? {})) out[SECTION_OF.get(id)!] = true;
  return out;
}

export const globalValue = (recipe: EditRecipe, id: GlobalControlId) => recipe.global?.[id] ?? controlOf(id).neutral;

export function setGlobal(recipe: EditRecipe, id: GlobalControlId, value: number): EditRecipe {
  const control = controlOf(id);
  return { ...recipe, global: { ...recipe.global, [id]: clamp(Math.round(value), control.min, control.max) } };
}

export const setGlobals = (recipe: EditRecipe, values: Partial<Record<GlobalControlId, number>>): EditRecipe =>
  Object.entries(values).reduce((next, [id, value]) => setGlobal(next, id as GlobalControlId, value!), recipe);

export function setCurve(recipe: EditRecipe, channel: CurveChannel, points: CurvePoint[] | undefined): EditRecipe {
  const curve = { ...recipe.curve };
  if (points) curve[channel] = points;
  else delete curve[channel];
  return { ...recipe, curve };
}

export const setMixer = (recipe: EditRecipe, hue: HueId, channel: MixerChannelId, value: number): EditRecipe => ({
  ...recipe,
  mixer: { ...recipe.mixer, [hue]: { ...recipe.mixer?.[hue], [channel]: clamp(Math.round(value), -100, 100) } },
});

export function setWheel(recipe: EditRecipe, wheel: GradingWheelId, values: Wheel): EditRecipe {
  const next: Wheel = { ...recipe.grading?.[wheel] };
  for (const channel of WHEEL_CHANNELS) {
    const value = values[channel.id];
    if (value !== undefined) next[channel.id] = clamp(Math.round(value), channel.min, channel.max);
  }
  return { ...recipe, grading: { ...recipe.grading, [wheel]: next } };
}

export function setGradingControl(recipe: EditRecipe, id: GradingControlId, value: number): EditRecipe {
  const control = GRADING_CONTROLS.find((c) => c.id === id)!;
  return { ...recipe, grading: { ...recipe.grading, [id]: clamp(Math.round(value), control.min, control.max) } };
}

export function resetSection(recipe: EditRecipe, section: SectionId): EditRecipe {
  const global = Object.fromEntries(Object.entries(recipe.global ?? {}).filter(([id]) => SECTION_OF.get(id) !== section));
  const next: EditRecipe = { ...recipe, global };
  if (section === "light") delete next.curve;
  if (section === "color") {
    delete next.mixer;
    delete next.grading;
  }
  return normalizeRecipe(next);
}

type Numbers = Record<string, number | undefined>;
const keysOf = (a?: object, b?: object) => new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);

function shiftNumbers(current: Numbers | undefined, from: Numbers | undefined, to: Numbers | undefined, replace: (key: string) => boolean = () => false) {
  const out: Numbers = { ...current };
  for (const key of keysOf(from, to)) {
    const was = from?.[key];
    const now = to?.[key];
    if (replace(key)) {
      if ((out[key] ?? undefined) === was) out[key] = now;
    } else out[key] = (out[key] ?? 0) - (was ?? 0) + (now ?? 0);
  }
  return out;
}

const sameCurve = (a?: CurvePoint[], b?: CurvePoint[]) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function shiftLook(recipe: EditRecipe, from: EditRecipe, to: EditRecipe): EditRecipe {
  const curve = { ...recipe.curve };
  for (const channel of keysOf(from.curve, to.curve) as Set<CurveChannel>) {
    if (!sameCurve(curve[channel], from.curve?.[channel])) continue;
    if (to.curve?.[channel]) curve[channel] = to.curve[channel];
    else delete curve[channel];
  }
  const grading: Record<string, unknown> = { ...recipe.grading };
  for (const key of keysOf(from.grading, to.grading)) {
    const was = (from.grading as Record<string, unknown> | undefined)?.[key];
    const now = (to.grading as Record<string, unknown> | undefined)?.[key];
    grading[key] = typeof was === "number" || typeof now === "number"
      ? shiftNumbers({ [key]: grading[key] as number }, { [key]: was as number }, { [key]: now as number })[key]
      : shiftNumbers(grading[key] as Numbers, was as Numbers, now as Numbers, (channel) => channel === "hue");
  }
  const mixer: Record<string, Numbers> = { ...(recipe.mixer as Record<string, Numbers>) };
  for (const hue of keysOf(from.mixer, to.mixer)) {
    mixer[hue] = shiftNumbers(mixer[hue], (from.mixer as Record<string, Numbers>)?.[hue], (to.mixer as Record<string, Numbers>)?.[hue]);
  }
  return {
    ...recipe,
    global: shiftNumbers(recipe.global, from.global, to.global) as EditRecipe["global"],
    curve,
    grading: grading as EditRecipe["grading"],
    mixer: mixer as EditRecipe["mixer"],
  };
}

const EMPTY: EditRecipe = { v: 2 };
const lookPart = (look: EditRecipe["look"]) => (look ? lookRecipe(look.id, look.amount) : EMPTY);

export function setLook(recipe: EditRecipe, id: LookId | null, amount: number): EditRecipe {
  const look = id && amount > 0 ? { id, amount: clamp(Math.round(amount), 0, 100) } : undefined;
  const next = normalizeRecipe({ ...shiftLook(recipe, lookPart(recipe.look), lookPart(look)), look });
  if (!look) delete next.look;
  return next;
}

export const setLookAmount = (recipe: EditRecipe, amount: number): EditRecipe =>
  recipe.look ? setLook(recipe, recipe.look.id, Math.max(1, amount)) : recipe;

export function resumeOf(details: Pick<GenerationDetails, "params" | "color" | "crop"> | undefined): Resume | null {
  if (!details) return null;
  const params = details.params.kind === "video" ? undefined : details.params;
  const source = (details.color ?? details.crop)?.source;
  if (!params || !source || source.kind !== "image" || (details.color && !params.recipe)) return null;
  return { item: source, ...(params.recipe ? { recipe: params.recipe as EditRecipe } : {}), ...(params.crop ? { frame: params.crop } : {}) };
}

export const AUTO_KEYS = ["temperature", "tint", "exposure", "contrast", "highlights", "shadows", "whites", "blacks"] as const satisfies readonly GlobalControlId[];

export const applyAuto = (recipe: EditRecipe, picked: Partial<Record<GlobalControlId, number>>): EditRecipe =>
  setGlobals(recipe, Object.fromEntries(AUTO_KEYS.map((id) => [id, picked[id] ?? 0])));
