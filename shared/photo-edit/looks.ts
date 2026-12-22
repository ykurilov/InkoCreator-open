import { GLOBAL_CONTROLS, GRADING_CONTROLS, MIXER_CHANNELS, WHEEL_CHANNELS } from "./controls.ts";
import { clamp } from "./layers.ts";
import type { LookId } from "./look-list.ts";
import { normalizeRecipe, type EditRecipe } from "./recipe.ts";

// Готовые стили — обычные наборы настроек на всё фото.

type LookValues = Omit<EditRecipe, "v" | "look" | "masks">;

const LOOK_VALUES: Record<LookId, LookValues> = {
  natural: { global: { exposure: 10, contrast: 10, highlights: -15, shadows: 15, vibrance: 20, clarity: 8 } },
  vivid: { global: { contrast: 25, highlights: -20, shadows: 10, whites: 10, blacks: -10, vibrance: 35, saturation: 12, clarity: 15, dehaze: 8 } },
  "warm-film": {
    global: { temperature: 18, tint: 4, contrast: -8, highlights: -15, vibrance: -5, saturation: -8, grain: 25, grainSize: 35 },
    curve: { rgb: [[0, 22], [64, 70], [192, 196], [255, 245]] },
    grading: { shadows: { hue: 30, sat: 12 }, highlights: { hue: 45, sat: 15 } },
  },
  "cool-cinema": {
    global: { temperature: -10, contrast: 15, highlights: -20, shadows: 10, saturation: -15, vignette: -15 },
    curve: { rgb: [[0, 10], [255, 250]] },
    mixer: { orange: { sat: 10, lum: 8 }, blue: { hue: -15 } },
    grading: { shadows: { hue: 190, sat: 28 }, highlights: { hue: 35, sat: 18 } },
  },
  faded: {
    global: { contrast: -25, highlights: -10, shadows: 15, vibrance: -10, saturation: -25 },
    curve: { rgb: [[0, 40], [70, 85], [190, 195], [255, 235]] },
  },
  "soft-portrait": {
    global: { exposure: 10, contrast: -10, highlights: -15, shadows: 10, temperature: 8, vibrance: 5, saturation: -5, texture: -25, clarity: -12 },
    mixer: { red: { lum: 5 }, orange: { sat: -10, lum: 10 } },
  },
  moody: {
    global: { exposure: -20, contrast: 20, highlights: -35, shadows: -15, blacks: -15, saturation: -20, clarity: 20, dehaze: 10, vignette: -35 },
    grading: { shadows: { hue: 210, sat: 15 } },
  },
  "golden-hour": {
    global: { exposure: 10, highlights: -10, shadows: 15, temperature: 30, tint: 8, vibrance: 15, dehaze: -15, vignette: -10 },
    grading: { midtones: { hue: 30, sat: 10 }, highlights: { hue: 40, sat: 25 } },
  },
  matte: {
    global: { contrast: -15, highlights: -20, shadows: 20, saturation: -10, clarity: -5 },
    curve: { rgb: [[0, 30], [255, 228]] },
  },
  "bw-contrast": {
    global: { contrast: 35, whites: 10, blacks: -15, saturation: -100, texture: 15, clarity: 25 },
    mixer: { red: { lum: -10 }, orange: { lum: 10 }, blue: { lum: -25 } },
  },
  "bw-soft": {
    global: { contrast: -15, highlights: -15, shadows: 15, saturation: -100, clarity: -10, grain: 10 },
    mixer: { orange: { lum: 10 } },
  },
  sepia: {
    global: { contrast: 5, saturation: -100, grain: 15 },
    grading: { midtones: { hue: 35, sat: 20 }, global: { hue: 35, sat: 35 } },
  },
};

export const LOOK_RECIPES = Object.fromEntries(
  Object.entries(LOOK_VALUES).map(([id, values]) => [id, normalizeRecipe({ v: 2, ...values })]),
) as Record<LookId, EditRecipe>;

const neutralOf = (controls: readonly { id: string; neutral: number }[]) => Object.fromEntries(controls.map((c) => [c.id, c.neutral])) as Record<string, number>;
const GLOBAL_NEUTRAL = neutralOf(GLOBAL_CONTROLS);
const MIXER_NEUTRAL = neutralOf(MIXER_CHANNELS);
const WHEEL_NEUTRAL = neutralOf(WHEEL_CHANNELS);
const GRADING_NEUTRAL = neutralOf(GRADING_CONTROLS);

const toward = (values: Record<string, number> | undefined, neutral: Record<string, number>, a: number, keep: readonly string[] = []) =>
  values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, keep.includes(k) ? v : Math.round(neutral[k]! + (v - neutral[k]!) * a)]));

export function lookRecipe(id: LookId, amount: number): EditRecipe {
  const look = LOOK_RECIPES[id];
  const a = clamp(Number.isFinite(amount) ? amount : 0, 0, 100) / 100;
  const grading = look.grading
    ? Object.fromEntries(
        Object.entries(look.grading).map(([k, v]) => [k, typeof v === "number" ? toward({ [k]: v }, GRADING_NEUTRAL, a)![k] : toward(v, WHEEL_NEUTRAL, a, ["hue"])]),
      )
    : undefined;
  return normalizeRecipe({
    v: 2,
    global: toward(look.global, GLOBAL_NEUTRAL, a),
    curve: look.curve && Object.fromEntries(Object.entries(look.curve).map(([ch, pts]) => [ch, pts.map(([x, y]) => [x, Math.round(x + (y - x) * a)])])),
    mixer: look.mixer && Object.fromEntries(Object.entries(look.mixer).map(([hue, v]) => [hue, toward(v, MIXER_NEUTRAL, a)])),
    grading,
  });
}
