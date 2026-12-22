import { GRADING_WHEELS, HUES, LOCAL_CONTROLS, type LocalControlId } from "./controls.ts";
import { clamp01, luma } from "./layers.ts";
import type { CurvePoint, EditRecipe } from "./recipe.ts";

// Рецепт → числа и таблицы для попиксельной обработки (сервер и шейдер экрана).

export const PIXEL_PARAMS = LOCAL_CONTROLS.map((c) => c.id) as LocalControlId[];
export const PARAM_COUNT = PIXEL_PARAMS.length;
export const P = Object.fromEntries(PIXEL_PARAMS.map((id, i) => [id, i])) as Record<LocalControlId, number>;

export const PARAM_LIMITS: Record<LocalControlId, [number, number]> = {
  exposure: [-5, 5],
  contrast: [-1, 1],
  highlights: [-1, 1],
  shadows: [-1, 1],
  whites: [-1, 1],
  blacks: [-1, 1],
  temperature: [-1, 1],
  tint: [-1, 1],
  saturation: [-1, 1],
  texture: [-1, 1],
  clarity: [-1, 1],
  dehaze: [-1, 1],
  sharpness: [-1, 1.5],
  noiseReduction: [0, 1],
};

export const CURVE_SIZE = 1024;
export const HUE_TABLE_SIZE = 360;
export const HUE_CENTERS = [0, 30, 60, 120, 180, 240, 270, 300];
const MIXER_HUE_SHIFT = 30;
const GRADING_TINT = 0.22;
const GRADING_LUM = 0.25;

export type EditNeeds = {
  linear: boolean;
  tone: boolean;
  haze: boolean;
  clarity: boolean;
  texture: boolean;
  sharp: boolean;
  nr: boolean;
  chromaNr: boolean;
};

export type Vignette = { amount: number; midpoint: number; feather: number };
export type Grain = { amount: number; size: number; roughness: number };
export type GradingTable = { wheels: Float32Array; balance: number; blending: number };

export type CompiledEdit = {
  neutral: boolean;
  params: Float32Array;
  masks: { id: string; local: Float32Array }[];
  vibrance: number;
  colorNoise: number;
  vignette: Vignette | null;
  grain: Grain | null;
  curves: Float32Array | null;
  mixer: Float32Array | null;
  grading: GradingTable | null;
  needs: EditNeeds;
};

const PER = 100;

function paramsOf(values: Partial<Record<LocalControlId, number>> | undefined, scale = 1): Float32Array {
  const out = new Float32Array(PARAM_COUNT);
  for (const id of PIXEL_PARAMS) out[P[id]] = ((values?.[id] ?? 0) / PER) * scale;
  return out;
}

/** Монотонная кубическая кривая (Фриц — Карлсон) → таблица CURVE_SIZE значений 0–1. */
export function curveTable(points: CurvePoint[]): Float32Array {
  const xs = points.map(([x]) => x / 255);
  const ys = points.map(([, y]) => y / 255);
  const n = xs.length;
  const slopes = new Float64Array(n);
  const secants = new Float64Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i += 1) secants[i] = (ys[i + 1]! - ys[i]!) / (xs[i + 1]! - xs[i]!);
  if (n === 2) slopes[0] = slopes[1] = secants[0]!;
  else {
    slopes[0] = secants[0]!;
    slopes[n - 1] = secants[n - 2]!;
    for (let i = 1; i < n - 1; i += 1) slopes[i] = secants[i - 1]! * secants[i]! <= 0 ? 0 : (secants[i - 1]! + secants[i]!) / 2;
    for (let i = 0; i < n - 1; i += 1) {
      const s = secants[i]!;
      if (s === 0) {
        slopes[i] = slopes[i + 1] = 0;
        continue;
      }
      const a = slopes[i]! / s;
      const b = slopes[i + 1]! / s;
      const h = a * a + b * b;
      if (h > 9) {
        const t = 3 / Math.sqrt(h);
        slopes[i] = t * a * s;
        slopes[i + 1] = t * b * s;
      }
    }
  }
  const table = new Float32Array(CURVE_SIZE);
  let seg = 0;
  for (let i = 0; i < CURVE_SIZE; i += 1) {
    const x = i / (CURVE_SIZE - 1);
    if (x <= xs[0]!) table[i] = ys[0]!;
    else if (x >= xs[n - 1]!) table[i] = ys[n - 1]!;
    else {
      while (x > xs[seg + 1]!) seg += 1;
      const h = xs[seg + 1]! - xs[seg]!;
      const t = (x - xs[seg]!) / h;
      const t2 = t * t;
      const t3 = t2 * t;
      table[i] = (2 * t3 - 3 * t2 + 1) * ys[seg]! + (t3 - 2 * t2 + t) * h * slopes[seg]! + (-2 * t3 + 3 * t2) * ys[seg + 1]! + (t3 - t2) * h * slopes[seg + 1]!;
    }
    table[i] = clamp01(table[i]!);
  }
  return table;
}

const identityCurve = () => Float32Array.from({ length: CURVE_SIZE }, (_, i) => i / (CURVE_SIZE - 1));

export function hueWeights(h: number, out: Float64Array): Float64Array {
  out.fill(0);
  const hue = ((h % 360) + 360) % 360;
  const count = HUE_CENTERS.length;
  for (let i = 0; i < count; i += 1) {
    const from = HUE_CENTERS[i]!;
    const to = i === count - 1 ? 360 : HUE_CENTERS[i + 1]!;
    if (hue >= from && hue < to) {
      const w = (1 + Math.cos((Math.PI * (hue - from)) / (to - from))) / 2;
      out[i] = w;
      out[(i + 1) % count] = 1 - w;
      break;
    }
  }
  return out;
}

function mixerTable(recipe: EditRecipe): Float32Array | null {
  if (!recipe.mixer) return null;
  const table = new Float32Array(HUE_TABLE_SIZE * 3);
  const weights = new Float64Array(HUE_CENTERS.length);
  for (let deg = 0; deg < HUE_TABLE_SIZE; deg += 1) {
    hueWeights(deg, weights);
    let shift = 0;
    let sat = 0;
    let lum = 0;
    HUES.forEach((hue, i) => {
      const v = recipe.mixer?.[hue.id];
      if (!v) return;
      shift += weights[i]! * ((v.hue ?? 0) / PER) * MIXER_HUE_SHIFT;
      sat += weights[i]! * ((v.sat ?? 0) / PER);
      lum += weights[i]! * ((v.lum ?? 0) / PER);
    });
    table[deg * 3] = shift;
    table[deg * 3 + 1] = sat;
    table[deg * 3 + 2] = lum;
  }
  return table;
}

export function tintDirection(hue: number): [number, number, number] {
  const h = (((hue % 360) + 360) % 360) / 60;
  const x = 1 - Math.abs((h % 2) - 1);
  const [r, g, b] = h < 1 ? [1, x, 0] : h < 2 ? [x, 1, 0] : h < 3 ? [0, 1, x] : h < 4 ? [0, x, 1] : h < 5 ? [x, 0, 1] : [1, 0, x];
  const y = luma(r, g, b);
  const dr = r - y;
  const dg = g - y;
  const db = b - y;
  const length = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) || 1;
  return [dr / length, dg / length, db / length];
}

function gradingTable(recipe: EditRecipe): GradingTable | null {
  const grading = recipe.grading;
  if (!grading) return null;
  const wheels = new Float32Array(GRADING_WHEELS.length * 4);
  GRADING_WHEELS.forEach((wheel, i) => {
    const v = grading[wheel.id];
    if (!v) return;
    const sat = ((v.sat ?? 0) / PER) * GRADING_TINT;
    const [r, g, b] = tintDirection(v.hue ?? 0);
    wheels[i * 4] = r * sat;
    wheels[i * 4 + 1] = g * sat;
    wheels[i * 4 + 2] = b * sat;
    wheels[i * 4 + 3] = ((v.lum ?? 0) / PER) * GRADING_LUM;
  });
  return { wheels, balance: (grading.balance ?? 0) / PER, blending: (grading.blending ?? 50) / PER };
}

export function compileRecipe(recipe: EditRecipe): CompiledEdit {
  const global = recipe.global ?? {};
  const params = paramsOf(global);
  const masks = (recipe.masks ?? []).map((m) => ({ id: m.id, local: paramsOf(m.local, (m.amount ?? 100) / PER) }));
  const used = (id: LocalControlId) => params[P[id]] !== 0 || masks.some((m) => m.local[P[id]] !== 0);

  const vignette = global.vignette ? { amount: global.vignette / PER, midpoint: (global.vignetteMidpoint ?? 50) / PER, feather: (global.vignetteFeather ?? 50) / PER } : null;
  const grain = global.grain ? { amount: global.grain / PER, size: (global.grainSize ?? 25) / PER, roughness: (global.grainRoughness ?? 50) / PER } : null;

  let curves: Float32Array | null = null;
  if (recipe.curve) {
    curves = new Float32Array(4 * CURVE_SIZE);
    (["rgb", "r", "g", "b"] as const).forEach((ch, i) => {
      const pts = recipe.curve?.[ch];
      curves!.set(pts ? curveTable(pts) : identityCurve(), i * CURVE_SIZE);
    });
  }

  const vibrance = (global.vibrance ?? 0) / PER;
  const colorNoise = (global.colorNoiseReduction ?? 0) / PER;
  const mixer = mixerTable(recipe);
  const grading = gradingTable(recipe);
  const needs: EditNeeds = {
    linear: (["exposure", "temperature", "tint", "dehaze", "highlights", "shadows"] as const).some(used),
    tone: used("highlights") || used("shadows"),
    haze: used("dehaze"),
    clarity: used("clarity"),
    texture: used("texture"),
    sharp: used("sharpness"),
    nr: used("noiseReduction"),
    chromaNr: colorNoise > 0,
  };
  const neutral = !params.some((v) => v !== 0) && !masks.length && !vibrance && !colorNoise && !vignette && !grain && !curves && !mixer && !grading;
  return { neutral, params, masks, vibrance, colorNoise, vignette, grain, curves, mixer, grading, needs };
}
