import { HUE_TABLE_SIZE, CURVE_SIZE, P, PARAM_COUNT, PARAM_LIMITS, PIXEL_PARAMS, type CompiledEdit } from "./compile.ts";
import {
  DECODE,
  LUMA_SCALE,
  bilinear,
  bilinearAxis,
  clamp01,
  coarseLayersOf,
  decode,
  encode,
  encodeWide,
  fineLayersOf,
  LayerScratch,
  fineMargin,
  layerRadii,
  luma,
  lumaQ,
  smoothstep,
  type CoarseLayers,
  type FineLayers,
  type LayerRadii,
  type Region,
} from "./layers.ts";
import type { Pixels } from "./pixels.ts";

// Эталон обработки пикселей редактора: по нему сервер сохраняет файл, с ним сверяется шейдер экрана.

export const WB_TEMPERATURE = 0.75;
export const WB_TINT_RB = 0.25;
export const WB_TINT_G = 0.5;
const TONE_STOPS = 1.6;
const SHADOWS_TO = 0.6;
const HIGHLIGHTS_FROM = 0.4;
const SHOULDER = 0.3;
const DEHAZE_MIN_T = 0.1;
const ENDS_RANGE = 0.15;
const CONTRAST_SOFTEN = 0.6;
const MIXER_LUM = 0.5;
const VIBRANCE = 0.8;
const SKIN_PROTECT = 0.35;
const SKIN_HUE = 25;
const SKIN_WIDTH = 25;
const VIBRANCE_DOWN = 0.8;
const CLARITY_AMOUNT = 1.2;
const TEXTURE_AMOUNT = 1.5;
const SHARP_AMOUNT = 1.6;
const DETAIL_KNEE = 0.16;
const VIGNETTE_DARK = 0.8;
const VIGNETTE_LIGHT = 0.7;
const GRAIN_UNIT_SHARE = 1 / 2000;
const GRAIN_CELL_MIN = 0.5;
const GRAIN_CELL_RANGE = 3;
const GRAIN_STRENGTH = 0.14;
const GRAIN_SEEDS = [0x9e3779b9, 0x7f4a7c15] as const;

/** Усиление каналов в линейном свете: тепло и оттенок (−1…1), общая яркость сохраняется. */
export function whiteBalance(temperature: number, tint: number, out: Float64Array = new Float64Array(3)): Float64Array {
  const r = Math.exp(WB_TEMPERATURE * temperature + WB_TINT_RB * tint);
  const g = Math.exp(-WB_TINT_G * tint);
  const b = Math.exp(-WB_TEMPERATURE * temperature + WB_TINT_RB * tint);
  const norm = luma(r, g, b);
  out[0] = r / norm;
  out[1] = g / norm;
  out[2] = b / norm;
  return out;
}

const shoulder = (v: number, k: number) => (v <= k ? v : k >= 1 ? 1 : k + (1 - k) * (1 - Math.exp(-(v - k) / (1 - k))));

const rgbHue = (r: number, g: number, b: number, max: number, span: number) => {
  const h = (max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span) * 60;
  return h < 0 ? h + 360 : h;
};

/** Детерминированный шум −1…1 в целой точке решётки (одинаково на экране и сервере). */
export function latticeNoise(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iy, 0x165667b1) ^ seed;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

export function valueNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const top = latticeNoise(ix, iy, seed) + (latticeNoise(ix + 1, iy, seed) - latticeNoise(ix, iy, seed)) * sx;
  const bottom = latticeNoise(ix, iy + 1, seed) + (latticeNoise(ix + 1, iy + 1, seed) - latticeNoise(ix, iy + 1, seed)) * sx;
  return top + (bottom - top) * sy;
}

const curveAt = (table: Float32Array, offset: number, v: number) => {
  const f = clamp01(v) * (CURVE_SIZE - 1);
  const i = Math.min(CURVE_SIZE - 2, f | 0);
  return table[offset + i]! + (table[offset + i + 1]! - table[offset + i]!) * (f - i);
};

export type MaskWeights = (row: number, out: Float32Array) => void;

export type RenderOptions = {
  frame?: Region;
  scale?: number;
  stripRows?: number;
  maskWeights?: MaskWeights;
  coarse?: CoarseLayers;
  scratch?: LayerScratch;
};

export type RenderPlan = {
  source: Pixels;
  edit: CompiledEdit;
  coarse: CoarseLayers;
  frame: Region;
  radii: LayerRadii;
  margin: number;
  scratch: LayerScratch;
};

export const STRIP_ROWS = 256;

export function prepareRender(source: Pixels, edit: CompiledEdit, options: Pick<RenderOptions, "frame" | "scale" | "coarse" | "scratch"> = {}): RenderPlan {
  const frame = options.frame ?? { left: 0, top: 0, width: source.width, height: source.height };
  const fits =
    [frame.left, frame.top, frame.width, frame.height].every(Number.isInteger) &&
    frame.left >= 0 &&
    frame.top >= 0 &&
    frame.width > 0 &&
    frame.height > 0 &&
    frame.left + frame.width <= source.width &&
    frame.top + frame.height <= source.height;
  if (!fits) throw new RangeError("Кадр выходит за картинку");
  const radii = layerRadii(Math.max(source.width, source.height), options.scale ?? 1);
  const coarse = edit.neutral ? { width: 1, height: 1, tone: null, clarity: null, haze: null } : (options.coarse ?? coarseLayersOf(source, edit.needs));
  return { source, edit, coarse, frame, radii, margin: fineMargin(edit.needs, radii), scratch: options.scratch ?? new LayerScratch() };
}

export const framePixels = (plan: RenderPlan, data?: Uint8Array | Uint8ClampedArray): Pixels => ({
  data: data ?? new Uint8ClampedArray(plan.frame.width * plan.frame.height * plan.source.channels),
  width: plan.frame.width,
  height: plan.frame.height,
  channels: plan.source.channels,
});

const contrastCh = (v: number, c: number) => v + c * ((v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) * (1 - v)) - v);
const dehazeCh = (v: number, air: number, dehaze: number, t: number) =>
  dehaze > 0 ? Math.max(0, (v - air) / Math.max(DEHAZE_MIN_T, 1 - dehaze * (1 - t)) + air) : v + (air - v) * -dehaze * (0.35 + 0.5 * (1 - t));

/** Строки y0…y1 (в кадре) — в out (размер кадра). Полосы независимы. */
export function renderStrip(plan: RenderPlan, y0: number, y1: number, out: Pixels, maskWeights?: MaskWeights): void {
  const { source, edit, coarse, frame, radii, margin, scratch } = plan;
  const { width: W, height: H, channels: inCh, data: src } = source;
  const { channels: outCh, data: dst } = out;
  const fw = frame.width;

  if (edit.neutral) {
    for (let y = y0; y < y1; y += 1) {
      const from = ((frame.top + y) * W + frame.left) * inCh;
      for (let x = 0; x < fw; x += 1) for (let c = 0; c < outCh; c += 1) dst[(y * fw + x) * outCh + c] = src[from + x * inCh + c]!;
    }
    return;
  }

  const { needs, params: G, masks, curves, mixer, grading, vignette, grain, vibrance, colorNoise } = edit;
  let fine: FineLayers | null = null;
  if (needs.texture || needs.sharp || needs.nr || needs.chromaNr) {
    const top = Math.max(0, frame.top + y0 - margin);
    const left = Math.max(0, frame.left - margin);
    fine = fineLayersOf(source, { left, top, width: Math.min(W, frame.left + fw + margin) - left, height: Math.min(H, frame.top + y1 + margin) - top }, needs, radii, scratch);
  }

  const cw = coarse.width;
  const cols = bilinearAxis(frame.left, cw, W, fw);
  const { tone, clarity: clarityLayer, haze } = coarse;
  const maskCount = masks.length;
  const weights = maskCount && maskWeights ? new Float32Array(fw * maskCount) : null;
  const pp = Float64Array.from(G);
  const varying: number[] = [];
  const mins = new Float64Array(PARAM_COUNT);
  const maxs = new Float64Array(PARAM_COUNT);
  if (weights) {
    for (let p = 0; p < PARAM_COUNT; p += 1) {
      const [min, max] = PARAM_LIMITS[PIXEL_PARAMS[p]!];
      mins[p] = min;
      maxs[p] = max;
      if (masks.some((mask) => mask.local[p] !== 0)) varying.push(p);
      else pp[p] = G[p]! < min ? min : G[p]! > max ? max : G[p]!;
    }
  }
  const varyingParams = Int32Array.from(varying);
  const varyingBalance = varying.includes(P.temperature) || varying.includes(P.tint);
  const varyingExposure = varying.includes(P.exposure);
  const gains = whiteBalance(pp[P.temperature]!, pp[P.tint]!);
  let expGain = 2 ** pp[P.exposure]!;
  let lastTemperature = pp[P.temperature]!;
  let lastTint = pp[P.tint]!;
  let lastExposure = pp[P.exposure]!;
  const airY = haze ? luma(haze.air[0], haze.air[1], haze.air[2]) : 0;

  const grainCell = grain ? Math.max(frame.width, frame.height) * GRAIN_UNIT_SHARE * (GRAIN_CELL_MIN + GRAIN_CELL_RANGE * grain.size) : 1;
  const vignetteFrom = vignette ? 0.2 + 0.7 * vignette.midpoint : 0;
  const vignetteLo = vignette ? vignetteFrom * (1 - 0.7 * vignette.feather) : 0;
  const vignetteHi = vignette ? vignetteFrom + (1.05 - vignetteFrom) * vignette.feather + 0.02 : 1;
  const gradeCenter = grading ? 0.5 - 0.25 * grading.balance : 0;
  const gradeHalf = grading ? 0.05 + 0.25 * grading.blending : 0;

  for (let y = y0; y < y1; y += 1) {
    const sy = frame.top + y;
    const v = Math.min(coarse.height - 1, Math.max(0, ((sy + 0.5) * coarse.height) / H - 0.5));
    const v0 = Math.floor(v);
    const r0 = v0 * cw;
    const r1 = Math.min(coarse.height - 1, v0 + 1) * cw;
    const fv = v - v0;
    const sample = (plane: Float32Array, x: number) => bilinear(plane, r0, r1, cols.i0[x]!, cols.i1[x]!, cols.f[x]!, fv);
    if (weights) maskWeights!(y, weights);
    const ny = vignette ? ((y + 0.5) / frame.height) * 2 - 1 : 0;
    const fineRow = fine ? (sy - fine.top) * fine.width - fine.left : 0;

    for (let x = 0; x < fw; x += 1) {
      const sx = frame.left + x;
      const si = (sy * W + sx) * inCh;
      const r8 = src[si]!;
      const g8 = src[si + 1]!;
      const b8 = src[si + 2]!;

      if (weights) {
        for (let vi = 0; vi < varyingParams.length; vi += 1) {
          const p = varyingParams[vi]!;
          let value = G[p]!;
          for (let k = 0; k < maskCount; k += 1) value += weights[x * maskCount + k]! * masks[k]!.local[p]!;
          pp[p] = value < mins[p]! ? mins[p]! : value > maxs[p]! ? maxs[p]! : value;
        }
        if (varyingBalance && (pp[P.temperature] !== lastTemperature || pp[P.tint] !== lastTint)) {
          lastTemperature = pp[P.temperature]!;
          lastTint = pp[P.tint]!;
          whiteBalance(lastTemperature, lastTint, gains);
        }
        if (varyingExposure && pp[P.exposure] !== lastExposure) expGain = 2 ** (lastExposure = pp[P.exposure]!);
      }

      const fi = fineRow + sx;
      const lq = fine ? fine.luma[fi]! : lumaQ(r8, g8, b8);
      const L = lq / LUMA_SCALE;
      let r: number;
      let g: number;
      let b: number;

      if (needs.linear) {
        r = DECODE[r8]! * gains[0]! * expGain;
        g = DECODE[g8]! * gains[1]! * expGain;
        b = DECODE[b8]! * gains[2]! * expGain;
        const dehaze = pp[P.dehaze]!;
        let t = 1;
        if (haze && dehaze !== 0) {
          t = Math.min(1, Math.max(0.05, sample(haze.a, x) * L + sample(haze.b, x)));
          r = dehazeCh(r, haze.air[0] * gains[0]! * expGain, dehaze, t);
          g = dehazeCh(g, haze.air[1] * gains[1]! * expGain, dehaze, t);
          b = dehazeCh(b, haze.air[2] * gains[2]! * expGain, dehaze, t);
        }
        const shadows = pp[P.shadows]!;
        const highlights = pp[P.highlights]!;
        if (tone && (shadows !== 0 || highlights !== 0)) {
          let base = decode(clamp01(sample(tone.a, x) * L + sample(tone.b, x))) * expGain;
          if (haze && dehaze !== 0) base = dehazeCh(base, airY * expGain, dehaze, t);
          const level = encodeWide(base);
          const stops = TONE_STOPS * (shadows * (1 - smoothstep(0, SHADOWS_TO, level)) + highlights * smoothstep(HIGHLIGHTS_FROM, 1, level));
          if (stops !== 0) {
            const k = 2 ** stops;
            r *= k; g *= k; b *= k;
          }
        }
        const knee = 1 - SHOULDER * clamp01(pp[P.exposure]!);
        r = encode(shoulder(r, knee));
        g = encode(shoulder(g, knee));
        b = encode(shoulder(b, knee));
      } else {
        r = r8 / 255; g = g8 / 255; b = b8 / 255;
      }

      const whites = pp[P.whites]!;
      if (whites !== 0) {
        const w = whites * ENDS_RANGE;
        r = clamp01(r + w * r * r * r);
        g = clamp01(g + w * g * g * g);
        b = clamp01(b + w * b * b * b);
      }
      const blacks = pp[P.blacks]!;
      if (blacks !== 0) {
        const bl = blacks * ENDS_RANGE;
        r = clamp01(r + bl * (1 - r) ** 3);
        g = clamp01(g + bl * (1 - g) ** 3);
        b = clamp01(b + bl * (1 - b) ** 3);
      }
      const contrast = pp[P.contrast]!;
      if (contrast > 0) {
        r = contrastCh(r, contrast); g = contrastCh(g, contrast); b = contrastCh(b, contrast);
      } else if (contrast < 0) {
        const k = 1 + CONTRAST_SOFTEN * contrast;
        r = 0.5 + (r - 0.5) * k; g = 0.5 + (g - 0.5) * k; b = 0.5 + (b - 0.5) * k;
      }

      if (curves) {
        r = curveAt(curves, CURVE_SIZE, curveAt(curves, 0, r));
        g = curveAt(curves, 2 * CURVE_SIZE, curveAt(curves, 0, g));
        b = curveAt(curves, 3 * CURVE_SIZE, curveAt(curves, 0, b));
      }

      if (mixer) {
        const max = Math.max(r, g, b);
        const span = max - Math.min(r, g, b);
        if (span > 1e-6) {
          const f = rgbHue(r, g, b, max, span) % HUE_TABLE_SIZE;
          const i = f | 0;
          const j = (i + 1) % HUE_TABLE_SIZE;
          const w = f - i;
          const shift = mixer[i * 3]! + (mixer[j * 3]! - mixer[i * 3]!) * w;
          const sat = mixer[i * 3 + 1]! + (mixer[j * 3 + 1]! - mixer[i * 3 + 1]!) * w;
          const lum = mixer[i * 3 + 2]! + (mixer[j * 3 + 2]! - mixer[i * 3 + 2]!) * w;
          const saturation = span / max;
          if (shift !== 0) {
            const y0 = luma(r, g, b);
            const angle = (shift * Math.PI) / 180;
            const cos = Math.cos(angle);
            const sin = Math.sin(angle) / Math.sqrt(3);
            const third = ((1 - cos) * (r + g + b)) / 3;
            const nr = r * cos + (b - g) * sin + third;
            const ng = g * cos + (r - b) * sin + third;
            const nb = b * cos + (g - r) * sin + third;
            const dy = y0 - luma(nr, ng, nb);
            r = nr + dy; g = ng + dy; b = nb + dy;
          }
          if (sat !== 0) {
            const y = luma(r, g, b);
            const k = Math.max(0, 1 + sat);
            r = y + (r - y) * k; g = y + (g - y) * k; b = y + (b - y) * k;
          }
          if (lum !== 0) {
            const k = 1 + lum * MIXER_LUM * saturation;
            r *= k; g *= k; b *= k;
          }
          r = clamp01(r); g = clamp01(g); b = clamp01(b);
        }
      }

      const saturation = pp[P.saturation]!;
      if (saturation !== 0 || vibrance !== 0) {
        const y = luma(r, g, b);
        let k = 1 + saturation;
        if (vibrance > 0) {
          const max = Math.max(r, g, b);
          const span = max - Math.min(r, g, b);
          const s = max > 0 ? span / max : 0;
          let skin = 0;
          if (span > 1e-6) {
            const away = Math.abs(rgbHue(r, g, b, max, span) - SKIN_HUE);
            skin = away < SKIN_WIDTH ? (1 + Math.cos((Math.PI * away) / SKIN_WIDTH)) / 2 : 0;
          }
          k *= 1 + vibrance * VIBRANCE * (1 - s) * (1 - SKIN_PROTECT * skin);
        } else if (vibrance < 0) k *= 1 + vibrance * VIBRANCE_DOWN;
        r = clamp01(y + (r - y) * k); g = clamp01(y + (g - y) * k); b = clamp01(y + (b - y) * k);
      }

      if (grading) {
        const y = luma(r, g, b);
        const ws = 1 - smoothstep(gradeCenter - 0.25 - gradeHalf, gradeCenter - 0.25 + gradeHalf, y);
        const wh = smoothstep(gradeCenter + 0.25 - gradeHalf, gradeCenter + 0.25 + gradeHalf, y);
        const wm = Math.max(0, 1 - ws - wh);
        const t = grading.wheels;
        r = clamp01(r + ws * (t[0]! + t[3]!) + wm * (t[4]! + t[7]!) + wh * (t[8]! + t[11]!) + t[12]! + t[15]!);
        g = clamp01(g + ws * (t[1]! + t[3]!) + wm * (t[5]! + t[7]!) + wh * (t[9]! + t[11]!) + t[13]! + t[15]!);
        b = clamp01(b + ws * (t[2]! + t[3]!) + wm * (t[6]! + t[7]!) + wh * (t[10]! + t[11]!) + t[14]! + t[15]!);
      }

      let boost = 0;
      let soften = 0;
      const clarity = pp[P.clarity]!;
      if (clarityLayer && clarity !== 0) {
        const d = L - (sample(clarityLayer.a, x) * L + sample(clarityLayer.b, x));
        if (clarity > 0) {
          const mid = 2 * luma(r, g, b) - 1;
          boost += clarity * CLARITY_AMOUNT * (1 - 0.7 * mid * mid) * d;
        } else soften += clarity * d;
      }
      if (fine) {
        const texture = pp[P.texture]!;
        if (fine.texture && texture !== 0) {
          const d = (lq - fine.texture[fi]!) / LUMA_SCALE;
          if (texture > 0) boost += texture * TEXTURE_AMOUNT * d; else soften += texture * d;
        }
        const sharpness = pp[P.sharpness]!;
        if (fine.sharp && sharpness !== 0) {
          const d = (lq - fine.sharp[fi]!) / LUMA_SCALE;
          if (sharpness > 0) boost += sharpness * SHARP_AMOUNT * d; else soften += sharpness * d;
        }
        const nr = pp[P.noiseReduction]!;
        if (fine.nr && nr > 0) soften += (nr * (fine.nr[fi]! - lq)) / LUMA_SCALE;
        if (fine.cbBlur && fine.crBlur && colorNoise > 0) {
          const dcb = (colorNoise * (fine.cbBlur[fi]! - (10_000 * b8 - lq))) / LUMA_SCALE;
          const dcr = (colorNoise * (fine.crBlur[fi]! - (10_000 * r8 - lq))) / LUMA_SCALE;
          r += dcr; b += dcb; g -= (0.2126 * dcr + 0.0722 * dcb) / 0.7152;
        }
      }
      const detail = boost / (1 + Math.abs(boost) / DETAIL_KNEE) + soften;
      if (detail !== 0) { r += detail; g += detail; b += detail; }

      if (vignette) {
        const nx = ((x + 0.5) / frame.width) * 2 - 1;
        const w = smoothstep(vignetteLo, vignetteHi, Math.sqrt((nx * nx + ny * ny) / 2));
        if (w > 0) {
          if (vignette.amount < 0) {
            const k = 1 + vignette.amount * VIGNETTE_DARK * w;
            r *= k; g *= k; b *= k;
          } else {
            const k = vignette.amount * VIGNETTE_LIGHT * w;
            r += (1 - r) * k; g += (1 - g) * k; b += (1 - b) * k;
          }
        }
      }

      if (grain) {
        const gx = (x + 0.5) / grainCell;
        const gy = (y + 0.5) / grainCell;
        const n = valueNoise(gx, gy, GRAIN_SEEDS[0]) * (1 - 0.5 * grain.roughness) + valueNoise(gx * 2, gy * 2, GRAIN_SEEDS[1]) * 0.7 * grain.roughness;
        const mid = Math.abs(2 * luma(clamp01(r), clamp01(g), clamp01(b)) - 1);
        const amount = n * grain.amount * GRAIN_STRENGTH * (0.35 + 0.65 * (1 - mid));
        r += amount; g += amount; b += amount;
      }

      const di = (y * fw + x) * outCh;
      dst[di] = Math.round(clamp01(r) * 255);
      dst[di + 1] = Math.round(clamp01(g) * 255);
      dst[di + 2] = Math.round(clamp01(b) * 255);
      if (outCh === 4) dst[di + 3] = inCh === 4 ? src[si + 3]! : 255;
    }
  }
}

export function renderImage(source: Pixels, edit: CompiledEdit, options: RenderOptions = {}): Pixels {
  const plan = prepareRender(source, edit, options);
  const out = framePixels(plan);
  const rows = Math.max(1, options.stripRows ?? STRIP_ROWS);
  for (let y = 0; y < plan.frame.height; y += rows) renderStrip(plan, y, Math.min(plan.frame.height, y + rows), out, options.maskWeights);
  return out;
}
