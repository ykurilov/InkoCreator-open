import { boxRadii, clamp, gaussKernel, luma, NO_BLUR_SIGMA, toLinear, toSrgb } from "./photo-edit/layers.ts";
import { WB_TEMPERATURE, WB_TINT_G, WB_TINT_RB, whiteBalance } from "./photo-edit/pixel.ts";
import { summaryOf } from "./photo-edit/stats.ts";

// Цвет и свет (прежний движок): настройки и правка пикселей на месте. 0 — без изменений.

export const COLOR_GROUPS = [
  { id: "light", label: "Свет" },
  { id: "color", label: "Цвет" },
  { id: "detail", label: "Детали" },
] as const;
export type ColorGroupId = (typeof COLOR_GROUPS)[number]["id"];

export const COLOR_CONTROLS = [
  { id: "exposure", group: "light", label: "Яркость", min: -100, max: 100, low: "темнее", high: "светлее" },
  { id: "contrast", group: "light", label: "Контраст", min: -100, max: 100, low: "мягче", high: "контрастнее" },
  { id: "highlights", group: "light", label: "Светлые участки", min: -100, max: 100, low: "приглушить", high: "ярче" },
  { id: "shadows", group: "light", label: "Тени", min: -100, max: 100, low: "глубже", high: "светлее" },
  { id: "midtones", group: "light", label: "Средние тона", min: -100, max: 100, low: "темнее", high: "светлее" },
  { id: "temperature", group: "color", label: "Тепло", min: -100, max: 100, low: "холоднее", high: "теплее" },
  { id: "tint", group: "color", label: "Оттенок", min: -100, max: 100, low: "зеленее", high: "пурпурнее" },
  { id: "saturation", group: "color", label: "Насыщенность", min: -100, max: 100, low: "бледнее", high: "сочнее" },
  { id: "clarity", group: "detail", label: "Чёткость", min: -100, max: 100, low: "мягче", high: "объёмнее" },
  { id: "sharpness", group: "detail", label: "Резкость", min: 0, max: 100, low: "как есть", high: "резче" },
] as const satisfies readonly { id: string; group: ColorGroupId; label: string; min: number; max: number; low: string; high: string }[];

export type ColorControlId = (typeof COLOR_CONTROLS)[number]["id"];
export type ColorSettings = Record<ColorControlId, number>;
export const COLOR_CONTROL_IDS = COLOR_CONTROLS.map((c) => c.id) as [ColorControlId, ...ColorControlId[]];
export const NEUTRAL_COLOR: ColorSettings = Object.fromEntries(COLOR_CONTROLS.map((c) => [c.id, 0])) as ColorSettings;
export const AUTO_CONTROL_IDS = ["temperature", "tint", "shadows", "highlights", "midtones"] as const satisfies readonly ColorControlId[];

export function normalizeColor(settings: Partial<Record<ColorControlId, number>>): ColorSettings {
  const out = { ...NEUTRAL_COLOR };
  for (const c of COLOR_CONTROLS) {
    const v = settings[c.id];
    if (typeof v === "number" && Number.isFinite(v)) out[c.id] = clamp(Math.round(v), c.min, c.max) || 0;
  }
  return out;
}

export const isNeutralColor = (settings: Partial<ColorSettings>) => COLOR_CONTROLS.every((c) => !settings[c.id]);
export const changedColor = (settings: Partial<ColorSettings>): Partial<ColorSettings> =>
  Object.fromEntries(COLOR_CONTROLS.filter((c) => settings[c.id]).map((c) => [c.id, settings[c.id]]));

export type ColorPixels = { data: Uint8Array | Uint8ClampedArray; width: number; height: number; channels: 3 | 4 };
export type ColorOptions = { unit: number; scale?: number };

const EXPOSURE_STOPS = 1.5;
const LEVEL_RANGE = 0.25;
const CONTRAST_SOFTEN = 0.6;
const SHARP_AMOUNT = 2;
const CLARITY_AMOUNT = 0.6;
const DETAIL_KNEE = 40;
const SHARP_SIGMA_SHARE = 1 / 1600;
const SHARP_MIN_SIGMA = 0.7;
const CLARITY_SIGMA_SHARE = 1 / 50;

function toneTables(settings: ColorSettings): [Float64Array, Float64Array, Float64Array] {
  const gains = whiteBalance(settings.temperature / 100, settings.tint / 100);
  const exposure = 2 ** ((settings.exposure / 100) * EXPOSURE_STOPS);
  const black = (-settings.shadows / 100) * LEVEL_RANGE;
  const white = 1 - (settings.highlights / 100) * LEVEL_RANGE;
  const gamma = 2 ** (-settings.midtones / 100);
  const contrast = settings.contrast / 100;
  return [0, 1, 2].map((ch) => {
    const gain = gains[ch]!;
    const table = new Float64Array(256);
    for (let i = 0; i < 256; i += 1) {
      let v = clamp((toSrgb(Math.max(0, toLinear(i / 255) * gain * exposure)) - black) / (white - black), 0, 1);
      if (gamma !== 1) v **= gamma;
      if (contrast > 0) v += contrast * ((v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) * (1 - v)) - v);
      else if (contrast < 0) v = 0.5 + (v - 0.5) * (1 + CONTRAST_SOFTEN * contrast);
      table[i] = v;
    }
    return table;
  }) as [Float64Array, Float64Array, Float64Array];
}

function toneAndSaturate(pixels: ColorPixels, s: ColorSettings) {
  const { data, channels } = pixels;
  const neutralTone = !s.temperature && !s.tint && !s.exposure && !s.shadows && !s.highlights && !s.midtones && !s.contrast;
  const tone = neutralTone ? null : toneTables(s);
  const factor = 1 + s.saturation / 100;
  if (!tone && factor === 1) return;
  for (let at = 0; at < data.length; at += channels) {
    let r = tone ? tone[0][data[at]!]! : data[at]! / 255;
    let g = tone ? tone[1][data[at + 1]!]! : data[at + 1]! / 255;
    let b = tone ? tone[2][data[at + 2]!]! : data[at + 2]! / 255;
    if (factor !== 1) {
      const y = luma(r, g, b);
      r = y + (r - y) * factor;
      g = y + (g - y) * factor;
      b = y + (b - y) * factor;
    }
    data[at] = clamp(Math.round(r * 255), 0, 255);
    data[at + 1] = clamp(Math.round(g * 255), 0, 255);
    data[at + 2] = clamp(Math.round(b * 255), 0, 255);
  }
}

function addDetail(pixels: ColorPixels, settings: ColorSettings, options: ColorOptions) {
  const scale = options.scale ?? 1;
  const sharpSigma = Math.max(SHARP_MIN_SIGMA, options.unit * SHARP_SIGMA_SHARE) * scale;
  const claritySigma = options.unit * CLARITY_SIGMA_SHARE * scale;
  const sharp = sharpSigma >= NO_BLUR_SIGMA ? settings.sharpness / 100 : 0;
  const clarity = claritySigma >= NO_BLUR_SIGMA ? settings.clarity / 100 : 0;
  if (!sharp && !clarity) return;
  const { data, width, height, channels } = pixels;
  const plane = new Uint8Array(width * height);
  for (let i = 0, at = 0; i < plane.length; i += 1, at += channels) plane[i] = Math.round(luma(data[at]!, data[at + 1]!, data[at + 2]!));
  const small = sharp ? blurPlane(plane, width, height, sharpSigma) : null;
  const large = clarity ? blurPlane(plane, width, height, claritySigma) : null;
  for (let i = 0, at = 0; i < plane.length; i += 1, at += channels) {
    let d = (small ? (plane[i]! - small[i]!) * sharp * SHARP_AMOUNT : 0) + (large ? (plane[i]! - large[i]!) * clarity * CLARITY_AMOUNT : 0);
    if (d === 0) continue;
    d /= 1 + Math.abs(d) / DETAIL_KNEE;
    data[at] = clamp(Math.round(data[at]! + d), 0, 255);
    data[at + 1] = clamp(Math.round(data[at + 1]! + d), 0, 255);
    data[at + 2] = clamp(Math.round(data[at + 2]! + d), 0, 255);
  }
}

export function applyColor(pixels: ColorPixels, settings: ColorSettings, options: ColorOptions): void {
  if (isNeutralColor(settings)) return;
  toneAndSaturate(pixels, settings);
  addDetail(pixels, settings, options);
}

type LineBlur = (a: Float64Array, b: Float64Array, length: number) => Float64Array;

function gaussLine(sigma: number): LineBlur {
  const kernel = gaussKernel(sigma);
  const radius = (kernel.length - 1) / 2;
  return (a, b, length) => {
    for (let i = 0; i < length; i += 1) {
      let total = 0;
      for (let k = -radius; k <= radius; k += 1) total += a[clamp(i + k, 0, length - 1)]! * kernel[k + radius]!;
      b[i] = total;
    }
    return b;
  };
}

function boxLine(sigma: number): LineBlur {
  const radii = boxRadii(sigma);
  return (a, b, length) => {
    let from = a;
    let to = b;
    for (const radius of radii) {
      const span = radius * 2 + 1;
      const at = (i: number) => from[clamp(i, 0, length - 1)]!;
      let sum = 0;
      for (let k = -radius; k <= radius; k += 1) sum += at(k);
      for (let i = 0; i < length; i += 1) {
        to[i] = sum / span;
        sum += at(i + radius + 1) - at(i - radius);
      }
      [from, to] = [to, from];
    }
    return from;
  };
}

export function blurPlane(plane: Uint8Array, width: number, height: number, sigma: number): Uint8Array {
  const line = sigma < 3 ? gaussLine(sigma) : boxLine(sigma);
  const rows = new Uint16Array(plane.length);
  const buffer = new Float64Array(Math.max(width, height));
  const scratch = new Float64Array(buffer.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) buffer[x] = plane[y * width + x]!;
    const out = line(buffer, scratch, width);
    for (let x = 0; x < width; x += 1) rows[y * width + x] = Math.round(out[x]! * 256);
  }
  const result = new Uint8Array(plane.length);
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) buffer[y] = rows[y * width + x]! / 256;
    const out = line(buffer, scratch, height);
    for (let y = 0; y < height; y += 1) result[y * width + x] = clamp(Math.round(out[y]!), 0, 255);
  }
  return result;
}

export type ColorStats = {
  mean: { r: number; g: number; b: number };
  brightness: number;
  darkest: number;
  median: number;
  brightest: number;
  clippedDark: number;
  clippedLight: number;
};

export function colorStats(pixels: ColorPixels): ColorStats {
  const { saturation: _s, ...stats } = summaryOf(pixels);
  return stats;
}

const AUTO_STRENGTH = 0.75;
const AUTO_LEVELS = 0.8;
const AUTO_MIDTONE_TARGET = 0.46;

export function autoColor(pixels: ColorPixels): ColorSettings {
  const { data, channels } = pixels;
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (const midtonesOnly of [true, false]) {
    for (let at = 0; at < data.length; at += channels) {
      if (channels === 4 && data[at + 3]! < 128) continue;
      const y = luma(data[at]!, data[at + 1]!, data[at + 2]!);
      if (midtonesOnly && (y < 20 || y > 235)) continue;
      r += toLinear(data[at]! / 255);
      g += toLinear(data[at + 1]! / 255);
      b += toLinear(data[at + 2]! / 255);
      count += 1;
    }
    if (count > 0) break;
  }
  if (count === 0 || r <= 0 || g <= 0 || b <= 0) return { ...NEUTRAL_COLOR };
  const stats = colorStats(pixels);
  const black = Math.min((stats.darkest / 255) * AUTO_LEVELS, LEVEL_RANGE);
  const white = 1 - Math.min((1 - stats.brightest / 255) * AUTO_LEVELS, LEVEL_RANGE);
  const middle = clamp((stats.median / 255 - black) / (white - black), 0.02, 0.98);
  const gamma = Math.log(AUTO_MIDTONE_TARGET) / Math.log(middle);
  return normalizeColor({
    temperature: (Math.log(b / r) / (2 * WB_TEMPERATURE)) * AUTO_STRENGTH * 100,
    tint: (Math.log(g / Math.sqrt(r * b)) / (WB_TINT_RB + WB_TINT_G)) * AUTO_STRENGTH * 100,
    shadows: -(black / LEVEL_RANGE) * 100,
    highlights: ((1 - white) / LEVEL_RANGE) * 100,
    midtones: clamp(-Math.log2(gamma) * 100 * 0.5, -50, 50),
  });
}
