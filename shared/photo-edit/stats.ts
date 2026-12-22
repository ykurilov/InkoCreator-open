import { compileRecipe } from "./compile.ts";
import { clamp, DECODE, luma } from "./layers.ts";
import { renderImage, WB_TEMPERATURE, WB_TINT_G, WB_TINT_RB } from "./pixel.ts";
import type { Histogram, Pixels } from "./pixels.ts";
import { normalizeRecipe, type Adjustments } from "./recipe.ts";

// Гистограмма, сводка и «Авто» редактора (только непрозрачные пиксели).

const OPAQUE = 128;
const CLIP_DARK = 2;
const CLIP_LIGHT = 253;
const opaqueAt = (p: Pixels, at: number) => p.channels === 3 || p.data[at + 3]! >= OPAQUE;

const sumRange = (arr: ArrayLike<number>, from: number, to: number) => {
  let s = 0;
  for (let i = from; i <= to; i += 1) s += arr[i]!;
  return s;
};

export function histogramOf(pixels: Pixels): Histogram {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const y = new Uint32Array(256);
  const { data, channels } = pixels;
  let count = 0;
  for (let at = 0; at < data.length; at += channels) {
    if (!opaqueAt(pixels, at)) continue;
    r[data[at]!]! += 1;
    g[data[at + 1]!]! += 1;
    b[data[at + 2]!]! += 1;
    y[Math.round(luma(data[at]!, data[at + 1]!, data[at + 2]!))]! += 1;
    count += 1;
  }
  return {
    r,
    g,
    b,
    luma: y,
    clippedDark: count ? sumRange(y, 0, CLIP_DARK) / count : 0,
    clippedLight: count ? sumRange(y, CLIP_LIGHT, 255) / count : 0,
  };
}

export type PhotoSummary = {
  mean: { r: number; g: number; b: number };
  brightness: number;
  darkest: number;
  median: number;
  brightest: number;
  saturation: number;
  clippedDark: number;
  clippedLight: number;
};

const EMPTY_SUMMARY: PhotoSummary = { mean: { r: 0, g: 0, b: 0 }, brightness: 0, darkest: 0, median: 0, brightest: 0, saturation: 0, clippedDark: 0, clippedLight: 0 };

function percentile(histogram: Float64Array, total: number, part: number) {
  const target = total * part;
  let seen = 0;
  for (let i = 0; i < 256; i += 1) {
    seen += histogram[i]!;
    if (seen >= target) return i;
  }
  return 255;
}

export function summaryOf(pixels: Pixels, weights?: Uint8Array | Uint8ClampedArray): PhotoSummary {
  const { data, channels } = pixels;
  const histogram = new Float64Array(256);
  let r = 0;
  let g = 0;
  let b = 0;
  let saturation = 0;
  let total = 0;
  for (let i = 0, at = 0; at < data.length; i += 1, at += channels) {
    if (!opaqueAt(pixels, at)) continue;
    const w = weights ? weights[i]! / 255 : 1;
    if (w <= 0) continue;
    const pr = data[at]!;
    const pg = data[at + 1]!;
    const pb = data[at + 2]!;
    const max = Math.max(pr, pg, pb);
    r += pr * w;
    g += pg * w;
    b += pb * w;
    saturation += max > 0 ? ((max - Math.min(pr, pg, pb)) / max) * w : 0;
    histogram[Math.round(luma(pr, pg, pb))]! += w;
    total += w;
  }
  if (total === 0) return structuredClone(EMPTY_SUMMARY);
  const round = (v: number) => Math.round(v * 10) / 10;
  const share = (v: number) => Math.round((v / total) * 1000) / 1000;
  return {
    mean: { r: round(r / total), g: round(g / total), b: round(b / total) },
    brightness: round(luma(r, g, b) / total),
    darkest: percentile(histogram, total, 0.005),
    median: percentile(histogram, total, 0.5),
    brightest: percentile(histogram, total, 0.995),
    saturation: round((saturation / total) * 100),
    clippedDark: share(sumRange(histogram, 0, CLIP_DARK)),
    clippedLight: share(sumRange(histogram, CLIP_LIGHT, 255)),
  };
}

export const AUTO_KEYS = ["temperature", "tint", "exposure", "contrast", "highlights", "shadows", "whites", "blacks"] as const;
type AutoKey = (typeof AUTO_KEYS)[number];

const AUTO_SIDE = 160;
const AUTO_WB_STRENGTH = 0.75;
const AUTO_WB_LIMIT = 60;
const AUTO_WB_MAX_SAT = 0.4;
const AUTO_MEDIAN = 112;
const AUTO_BRIGHTEST = 246;
const AUTO_DARKEST = 6;
const AUTO_EXPOSURE_LIMIT = 150;
const AUTO_ENDS_LIMIT = 40;
const AUTO_BRIGHT_FROM = 245;
const AUTO_DEEP_TO = 30;

function reduced(pixels: Pixels, side: number): Pixels {
  const { width, height, channels, data } = pixels;
  const k = Math.min(1, side / Math.max(width, height));
  const w = Math.max(1, Math.round(width * k));
  const h = Math.max(1, Math.round(height * k));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy += 1)
        for (let sx = x0; sx < x1; sx += 1) {
          const at = (sy * width + sx) * channels;
          const alpha = channels === 4 ? data[at + 3]! : 255;
          r += data[at]! * alpha;
          g += data[at + 1]! * alpha;
          b += data[at + 2]! * alpha;
          a += alpha;
        }
      const o = (y * w + x) * 4;
      out[o] = a ? r / a : 0;
      out[o + 1] = a ? g / a : 0;
      out[o + 2] = a ? b / a : 0;
      out[o + 3] = a / ((y1 - y0) * (x1 - x0));
    }
  }
  return { data: out, width: w, height: h, channels: 4 };
}

function autoWhiteBalance(pixels: Pixels): { temperature: number; tint: number } {
  const { data } = pixels;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (data[at + 3]! < OPAQUE) continue;
    const pr = data[at]!;
    const pg = data[at + 1]!;
    const pb = data[at + 2]!;
    const y = luma(pr, pg, pb);
    if (y < 20 || y > 235) continue;
    const max = Math.max(pr, pg, pb);
    const weight = Math.max(0, 1 - (max - Math.min(pr, pg, pb)) / max / AUTO_WB_MAX_SAT) ** 2;
    r += DECODE[pr]! * weight;
    g += DECODE[pg]! * weight;
    b += DECODE[pb]! * weight;
  }
  if (r <= 0 || g <= 0 || b <= 0) return { temperature: 0, tint: 0 };
  const limit = (v: number) => Math.round(clamp(v * AUTO_WB_STRENGTH * 100, -AUTO_WB_LIMIT, AUTO_WB_LIMIT));
  return {
    temperature: limit(Math.log(b / r) / (2 * WB_TEMPERATURE)),
    tint: limit(Math.log(g / Math.sqrt(r * b)) / (WB_TINT_G + WB_TINT_RB)),
  };
}

function searchUp(min: number, max: number, reaches: (value: number) => boolean): number {
  let lo = min;
  let hi = max;
  if (reaches(lo)) return lo;
  if (!reaches(hi)) return hi;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (reaches(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

export function autoAdjustments(pixels: Pixels): Adjustments {
  const small = reduced(pixels, AUTO_SIDE);
  if (!histogramOf(small).luma.some((n) => n > 0)) return {};
  const adjust: Partial<Record<AutoKey, number>> = { ...autoWhiteBalance(small) };
  const rendered = (extra: Partial<Record<AutoKey, number>> = {}) =>
    renderImage(small, compileRecipe(normalizeRecipe({ v: 2, global: { ...adjust, ...extra } })));
  const look = (extra?: Partial<Record<AutoKey, number>>) => summaryOf(rendered(extra));

  adjust.exposure = searchUp(-AUTO_EXPOSURE_LIMIT / 5, AUTO_EXPOSURE_LIMIT / 5, (step) => look({ exposure: step * 5 }).median >= AUTO_MEDIAN) * 5;
  const { luma: bins } = histogramOf(rendered());
  const total = sumRange(bins, 0, 255);
  const bright = sumRange(bins, AUTO_BRIGHT_FROM, 255) / total;
  const deep = sumRange(bins, 0, AUTO_DEEP_TO) / total;
  if (bright > 0.01) adjust.highlights = -Math.round(Math.min(60, 20 + bright * 200));
  if (deep > 0.05) adjust.shadows = Math.round(Math.min(50, 10 + deep * 100));

  adjust.whites = searchUp(0, AUTO_ENDS_LIMIT, (w) => look({ whites: w }).brightest >= AUTO_BRIGHTEST);
  adjust.blacks = -searchUp(0, AUTO_ENDS_LIMIT, (k) => look({ blacks: -k }).darkest <= AUTO_DARKEST);

  const out: Adjustments = {};
  for (const key of AUTO_KEYS) if (adjust[key]) out[key] = adjust[key];
  return out;
}
