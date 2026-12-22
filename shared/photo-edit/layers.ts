import type { EditNeeds } from "./compile.ts";
import type { Pixels } from "./pixels.ts";

// Слои картинки для движка редактора: крупные (guided filter по уменьшенной копии) и мелкие (целочисленные по полосе).

export const LUMA_SCALE = 2_550_000;
export const lumaQ = (r: number, g: number, b: number) => 2126 * r + 7152 * g + 722 * b;
export const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
export const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);
export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const smooth01 = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
export const smoothstep = (from: number, to: number, v: number) => smooth01((v - from) / (to - from));

export const COARSE_SIDE = 512;
const TONE_RADIUS = 0.04;
const TONE_EPS = 0.012;
const CLARITY_RADIUS = 0.02;
const CLARITY_EPS = 0.004;
const HAZE_PATCH = 0.012;
const HAZE_RADIUS = 0.03;
const HAZE_EPS = 0.001;
const HAZE_OMEGA = 0.95;
const HAZE_AIR_SHARE = 0.001;

const TEXTURE_SIGMA = 0.004;
const CHROMA_SIGMA_SHARE = 1 / 1000;
const CHROMA_MIN_SIGMA = 1.5;
const SHARP_SIGMA_SHARE = 1 / 1600;
const SHARP_MIN_SIGMA = 0.7;
const NR_RADIUS_FILE = 2;
const NR_EPS = 0.04 ** 2 * LUMA_SCALE ** 2;
export const NO_BLUR_SIGMA = 0.2;
const GAUSS_KERNEL_LIMIT = 2.5;
const NR_A_SCALE = 65536;

// ── Свет: коды sRGB ↔ линейный свет ──────────────────────────────────────────

export const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
export const toSrgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
export const DECODE = Float64Array.from({ length: 256 }, (_, i) => toLinear(i / 255));
export const TABLE_STEPS = 4096;
export const ENCODE_TABLE = Float64Array.from({ length: TABLE_STEPS + 1 }, (_, i) => toSrgb(i / TABLE_STEPS));
export const DECODE_TABLE = Float64Array.from({ length: TABLE_STEPS + 1 }, (_, i) => toLinear(i / TABLE_STEPS));

const lookup = (table: Float64Array, v: number) => {
  if (v <= 0) return table[0]!;
  if (v >= 1) return table[TABLE_STEPS]!;
  const f = v * TABLE_STEPS;
  const i = f | 0;
  return table[i]! + (table[i + 1]! - table[i]!) * (f - i);
};
export const encode = (v: number) => lookup(ENCODE_TABLE, v);
export const decode = (v: number) => lookup(DECODE_TABLE, v);
export const encodeWide = (v: number) => (v <= 1 ? encode(v) : 1.055 * v ** (1 / 2.4) - 0.055);

// ── Общие сетки и билинейная выборка ─────────────────────────────────────────

export type BilinearAxis = { i0: Int32Array; i1: Int32Array; f: Float64Array };

/** Индексы и доли соседних точек уменьшенной копии для отрезка full (центры пикселей, края — повтор). */
export function bilinearAxis(from: number, size: number, full: number, count: number): BilinearAxis {
  const i0 = new Int32Array(count);
  const i1 = new Int32Array(count);
  const f = new Float64Array(count);
  for (let k = 0; k < count; k += 1) {
    const u = Math.min(size - 1, Math.max(0, ((from + k + 0.5) * size) / full - 0.5));
    i0[k] = Math.floor(u);
    i1[k] = Math.min(size - 1, i0[k]! + 1);
    f[k] = u - i0[k]!;
  }
  return { i0, i1, f };
}

export const bilinear = (plane: Float32Array, r0: number, r1: number, i0: number, i1: number, fu: number, fv: number) => {
  const a = plane[r0 + i0]! + (plane[r0 + i1]! - plane[r0 + i0]!) * fu;
  const b = plane[r1 + i0]! + (plane[r1 + i1]! - plane[r1 + i0]!) * fu;
  return a + (b - a) * fv;
};

// ── Крупные слои ─────────────────────────────────────────────────────────────

export type GuidedLayer = { a: Float32Array; b: Float32Array };
export type CoarseLayers = {
  width: number;
  height: number;
  tone: GuidedLayer | null;
  clarity: GuidedLayer | null;
  haze: (GuidedLayer & { air: [number, number, number] }) | null;
};

export const coarseSizeOf = (width: number, height: number) => {
  const fit = Math.min(1, COARSE_SIDE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) };
};

/** Доли пикселей исходной, попадающие в каждый пиксель копии (по одной оси). */
export function areaWeights(from: number, to: number) {
  const step = from / to;
  const starts = new Int32Array(from);
  const firstWeights = new Float64Array(from);
  for (let i = 0; i < from; i += 1) {
    const target = Math.min(to - 1, Math.floor(i / step));
    const boundary = (target + 1) * step;
    starts[i] = target;
    firstWeights[i] = boundary >= i + 1 || target === to - 1 ? 1 : boundary - i;
  }
  return { starts, firstWeights, norm: 1 / step };
}

/** Уменьшение «по площади» (или билинейное увеличение, если цель крупнее исходника): mode="luma" → [luma], "luma-linear" → [luma, r, g, b], "srgb" → [r, g, b]. */
export function downscalePlanes(source: Pixels, width: number, height: number, mode: "luma" | "luma-linear" | "srgb"): Float64Array[] {
  const count = mode === "luma" ? 1 : mode === "srgb" ? 3 : 4;
  const out = Array.from({ length: count }, () => new Float64Array(width * height));
  const { data, channels: stride } = source;
  if (width > source.width || height > source.height) {
    const cols = bilinearAxis(0, source.width, width, width);
    const rows = bilinearAxis(0, source.height, height, height);
    const sample = (at00: number, at10: number, at01: number, at11: number, fu: number, fv: number, read: (at: number) => number) => {
      const a = read(at00) + (read(at10) - read(at00)) * fu;
      const b = read(at01) + (read(at11) - read(at01)) * fu;
      return a + (b - a) * fv;
    };
    for (let y = 0; y < height; y += 1) {
      const r0 = rows.i0[y]! * source.width;
      const r1 = rows.i1[y]! * source.width;
      const fv = rows.f[y]!;
      const dstRow = y * width;
      for (let x = 0; x < width; x += 1) {
        const x0 = cols.i0[x]!;
        const x1 = cols.i1[x]!;
        const fu = cols.f[x]!;
        const at00 = (r0 + x0) * stride;
        const at10 = (r0 + x1) * stride;
        const at01 = (r1 + x0) * stride;
        const at11 = (r1 + x1) * stride;
        const dst = dstRow + x;
        if (mode === "srgb") {
          out[0]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => data[at]! / 255);
          out[1]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => data[at + 1]! / 255);
          out[2]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => data[at + 2]! / 255);
        } else {
          out[0]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => lumaQ(data[at]!, data[at + 1]!, data[at + 2]!) / LUMA_SCALE);
          if (mode === "luma-linear") {
            out[1]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => DECODE[data[at]!]!);
            out[2]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => DECODE[data[at + 1]!]!);
            out[3]![dst] = sample(at00, at10, at01, at11, fu, fv, (at) => DECODE[data[at + 2]!]!);
          }
        }
      }
    }
    return out;
  }
  const cols = areaWeights(source.width, width);
  const rows = areaWeights(source.height, height);
  const row = Array.from({ length: count }, () => new Float64Array(width));
  const add = (buf: Float64Array, target: number, v: number, first: number) => {
    buf[target]! += v * first;
    if (first < 1) buf[target + 1]! += v * (1 - first);
  };
  for (let y = 0; y < source.height; y += 1) {
    for (const r of row) r.fill(0);
    for (let x = 0, at = y * source.width * stride; x < source.width; x += 1, at += stride) {
      const target = cols.starts[x]!;
      const first = cols.firstWeights[x]!;
      const r8 = data[at]!;
      const g8 = data[at + 1]!;
      const b8 = data[at + 2]!;
      if (mode === "srgb") {
        add(row[0]!, target, r8 / 255, first);
        add(row[1]!, target, g8 / 255, first);
        add(row[2]!, target, b8 / 255, first);
      } else {
        add(row[0]!, target, lumaQ(r8, g8, b8) / LUMA_SCALE, first);
        if (mode === "luma-linear") {
          add(row[1]!, target, DECODE[r8]!, first);
          add(row[2]!, target, DECODE[g8]!, first);
          add(row[3]!, target, DECODE[b8]!, first);
        }
      }
    }
    const target = rows.starts[y]!;
    const first = rows.firstWeights[y]!;
    for (let c = 0; c < count; c += 1) {
      const plane = out[c]!;
      const line = row[c]!;
      for (let x = 0; x < width; x += 1) {
        plane[target * width + x]! += line[x]! * first;
        if (first < 1) plane[(target + 1) * width + x]! += line[x]! * (1 - first);
      }
    }
  }
  const norm = cols.norm * rows.norm;
  for (const plane of out) for (let i = 0; i < plane.length; i += 1) plane[i]! *= norm;
  return out;
}

/** Среднее в окне (2r+1)² с обрезкой у краёв по таблице накопленных сумм, с записью в готовый буфер. */
export function boxMeanInto<T extends Float32Array | Float64Array>(
  src: Float64Array,
  width: number,
  height: number,
  r: number,
  out: T,
  integral = new Float64Array((width + 1) * (height + 1)),
): T {
  const stride = width + 1;
  for (let y = 0; y < height; y += 1) {
    let line = 0;
    for (let x = 0; x < width; x += 1) {
      line += src[y * width + x]!;
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1]! + line;
    }
  }
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height, y + r + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width, x + r + 1);
      out[y * width + x] =
        (integral[y1 * stride + x1]! - integral[y0 * stride + x1]! - integral[y1 * stride + x0]! + integral[y0 * stride + x0]!) /
        ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

export const boxMean = (src: Float64Array, width: number, height: number, r: number): Float64Array =>
  boxMeanInto(src, width, height, r, new Float64Array(width * height));

/** Сглаживание p по краям картинки guide (He, 2010): средние коэффициенты a, b — для сборки в полном размере. */
export function guidedLayer(guide: Float64Array, p: Float64Array, width: number, height: number, r: number, eps: number): GuidedLayer {
  const n = guide.length;
  const ii = new Float64Array(n);
  const ip = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    ii[i] = guide[i]! * guide[i]!;
    ip[i] = guide[i]! * p[i]!;
  }
  const meanI = boxMean(guide, width, height, r);
  const meanP = guide === p ? meanI : boxMean(p, width, height, r);
  const meanII = boxMean(ii, width, height, r);
  const meanIP = guide === p ? meanII : boxMean(ip, width, height, r);
  const a = new Float64Array(n);
  const b = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    a[i] = (meanIP[i]! - meanI[i]! * meanP[i]!) / (Math.max(0, meanII[i]! - meanI[i]! * meanI[i]!) + eps);
    b[i] = meanP[i]! - a[i]! * meanI[i]!;
  }
  return { a: Float32Array.from(boxMean(a, width, height, r)), b: Float32Array.from(boxMean(b, width, height, r)) };
}

function minFilter(src: Float64Array, width: number, height: number, r: number): Float64Array {
  const rows = new Float64Array(src.length);
  const out = new Float64Array(src.length);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      let m = Infinity;
      for (let k = Math.max(0, x - r); k <= Math.min(width - 1, x + r); k += 1) m = Math.min(m, src[y * width + k]!);
      rows[y * width + x] = m;
    }
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      let m = Infinity;
      for (let k = Math.max(0, y - r); k <= Math.min(height - 1, y + r); k += 1) m = Math.min(m, rows[k * width + x]!);
      out[y * width + x] = m;
    }
  return out;
}

function hazeLayer(guide: Float64Array, linear: Float64Array[], width: number, height: number, long: number): CoarseLayers["haze"] {
  const [red, green, blue] = linear as [Float64Array, Float64Array, Float64Array];
  const patch = Math.max(1, Math.round(HAZE_PATCH * long));
  const n = width * height;
  const dark = new Float64Array(n);
  for (let i = 0; i < n; i += 1) dark[i] = Math.min(red[i]!, green[i]!, blue[i]!);
  const darkMin = minFilter(dark, width, height, patch);
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => darkMin[j]! - darkMin[i]! || i - j);
  const take = Math.max(1, Math.round(n * HAZE_AIR_SHARE));
  const air: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < take; k += 1) {
    const idx = order[k]!;
    air[0] += red[idx]!;
    air[1] += green[idx]!;
    air[2] += blue[idx]!;
  }
  for (let c = 0; c < 3; c += 1) air[c] = Math.max(0.05, air[c]! / take);
  const normalized = new Float64Array(n);
  for (let i = 0; i < n; i += 1) normalized[i] = Math.min(red[i]! / air[0], green[i]! / air[1], blue[i]! / air[2]);
  const darkNormal = minFilter(normalized, width, height, patch);
  const transmission = new Float64Array(n);
  for (let i = 0; i < n; i += 1) transmission[i] = clamp01(1 - HAZE_OMEGA * darkNormal[i]!);
  return { ...guidedLayer(guide, transmission, width, height, Math.max(1, Math.round(HAZE_RADIUS * long)), HAZE_EPS), air };
}

/** Крупные слои по всей исходной картинке (не по кадру): одни и те же для экрана и файла. */
export function coarseLayersOf(source: Pixels, needs: EditNeeds): CoarseLayers {
  const { width, height } = coarseSizeOf(source.width, source.height);
  const long = Math.max(width, height);
  if (!needs.tone && !needs.clarity && !needs.haze) return { width, height, tone: null, clarity: null, haze: null };
  const [guide, ...linear] = downscalePlanes(source, width, height, needs.haze ? "luma-linear" : "luma") as [Float64Array, ...Float64Array[]];
  return {
    width,
    height,
    tone: needs.tone ? guidedLayer(guide, guide, width, height, Math.max(1, Math.round(TONE_RADIUS * long)), TONE_EPS) : null,
    clarity: needs.clarity ? guidedLayer(guide, guide, width, height, Math.max(1, Math.round(CLARITY_RADIUS * long)), CLARITY_EPS) : null,
    haze: needs.haze ? hazeLayer(guide, linear, width, height, long) : null,
  };
}

// ── Мелкие слои ──────────────────────────────────────────────────────────────

export type LayerRadii = { texture: number; sharp: number; nr: number; chroma: number };

export const layerRadii = (long: number, scale = 1): LayerRadii => ({
  texture: TEXTURE_SIGMA * long,
  sharp: Math.max(SHARP_MIN_SIGMA, (long / scale) * SHARP_SIGMA_SHARE) * scale,
  nr: Math.max(1, Math.round(NR_RADIUS_FILE * scale)),
  chroma: Math.max(CHROMA_MIN_SIGMA, (long / scale) * CHROMA_SIGMA_SHARE) * scale,
});

/** Три окна, которые вместе дают Гаусс с этой сигмой (радиусы окон). */
export function boxRadii(sigma: number): number[] {
  const ideal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
  let lower = Math.floor(ideal);
  if (lower % 2 === 0) lower -= 1;
  const m = Math.round((12 * sigma * sigma - 3 * lower * lower - 12 * lower - 9) / (-4 * lower - 4));
  return [0, 1, 2].map((i) => ((i < m ? lower : lower + 2) - 1) / 2);
}

export function gaussKernel(sigma: number): Float64Array {
  const radius = Math.ceil(sigma * 3);
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i += 1) sum += kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < kernel.length; i += 1) kernel[i]! /= sum;
  return kernel;
}

export function blurSupport(sigma: number): number {
  if (sigma < NO_BLUR_SIGMA) return 0;
  return sigma < GAUSS_KERNEL_LIMIT ? Math.ceil(sigma * 3) : boxRadii(sigma).reduce((sum, r) => sum + r, 0);
}

const clampIndex = (i: number, n: number) => (i < 0 ? 0 : i >= n ? n - 1 : i);

export class LayerScratch {
  private readonly ints = new Map<string, Int32Array>();
  private readonly floats = new Map<string, Float64Array>();

  int(name: string, length: number): Int32Array {
    let buffer = this.ints.get(name);
    if (!buffer || buffer.length < length) this.ints.set(name, (buffer = new Int32Array(length)));
    return buffer.subarray(0, length);
  }

  float(name: string, length: number): Float64Array {
    let buffer = this.floats.get(name);
    if (!buffer || buffer.length < length) this.floats.set(name, (buffer = new Float64Array(length)));
    return buffer.subarray(0, length);
  }
}

export function blurInt(
  src: Int32Array,
  width: number,
  height: number,
  sigma: number,
  out: Int32Array = new Int32Array(src.length),
  temp: Int32Array = new Int32Array(src.length),
): Int32Array {
  let from: Int32Array = src;
  let to = temp;
  const swap = () => {
    from = to;
    to = to === temp ? out : temp;
  };
  const sums = new Float64Array(width);
  if (sigma < GAUSS_KERNEL_LIMIT) {
    const kernel = gaussKernel(sigma);
    const radius = (kernel.length - 1) / 2;
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        let total = 0;
        for (let k = -radius; k <= radius; k += 1) total += from[row + clampIndex(x + k, width)]! * kernel[k + radius]!;
        to[row + x] = Math.round(total);
      }
    }
    swap();
    for (let y = 0; y < height; y += 1) {
      sums.fill(0);
      for (let k = -radius; k <= radius; k += 1) {
        const weight = kernel[k + radius]!;
        const row = clampIndex(y + k, height) * width;
        for (let x = 0; x < width; x += 1) sums[x]! += from[row + x]! * weight;
      }
      for (let x = 0; x < width; x += 1) to[y * width + x] = Math.round(sums[x]!);
    }
    return out;
  }
  const radii = boxRadii(sigma);
  for (const r of radii) {
    const inv = 1 / (2 * r + 1);
    const lo = Math.min(width, r);
    const hi = Math.max(lo, width - r - 1);
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      let sum = 0;
      for (let k = -r; k <= r; k += 1) sum += from[row + clampIndex(k, width)]!;
      let x = 0;
      for (; x < lo; x += 1) {
        to[row + x] = Math.floor(sum * inv + 0.5);
        sum += from[row + clampIndex(x + r + 1, width)]! - from[row + clampIndex(x - r, width)]!;
      }
      for (let at = row + x; x < hi; x += 1, at += 1) {
        to[at] = Math.floor(sum * inv + 0.5);
        sum += from[at + r + 1]! - from[at - r]!;
      }
      for (; x < width; x += 1) {
        to[row + x] = Math.floor(sum * inv + 0.5);
        sum += from[row + clampIndex(x + r + 1, width)]! - from[row + clampIndex(x - r, width)]!;
      }
    }
    swap();
  }
  for (const r of radii) {
    const inv = 1 / (2 * r + 1);
    sums.fill(0);
    for (let k = -r; k <= r; k += 1) {
      const row = clampIndex(k, height) * width;
      for (let x = 0; x < width; x += 1) sums[x]! += from[row + x]!;
    }
    for (let y = 0; y < height; y += 1) {
      const add = clampIndex(y + r + 1, height) * width;
      const drop = clampIndex(y - r, height) * width;
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        const s = sums[x]!;
        to[row + x] = Math.floor(s * inv + 0.5);
        sums[x] = s + from[add + x]! - from[drop + x]!;
      }
    }
    swap();
  }
  if (from !== out) out.set(from);
  return out;
}

function windowSums(src: ArrayLike<number>, width: number, height: number, r: number, rows: Float64Array, out: Float64Array): Float64Array {
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let k = 0; k <= Math.min(r, width - 1); k += 1) sum += src[row + k]!;
    for (let x = 0; x < width; x += 1) {
      rows[row + x] = sum;
      if (x + r + 1 < width) sum += src[row + x + r + 1]!;
      if (x - r >= 0) sum -= src[row + x - r]!;
    }
  }
  const line = new Float64Array(width);
  for (let k = 0; k <= Math.min(r, height - 1); k += 1) for (let x = 0; x < width; x += 1) line[x]! += rows[k * width + x]!;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) out[y * width + x] = line[x]!;
    if (y + r + 1 < height) for (let x = 0; x < width; x += 1) line[x]! += rows[(y + r + 1) * width + x]!;
    if (y - r >= 0) for (let x = 0; x < width; x += 1) line[x]! -= rows[(y - r) * width + x]!;
  }
  return out;
}

const windowCount = (x: number, y: number, width: number, height: number, r: number) =>
  (Math.min(height - 1, y + r) - Math.max(0, y - r) + 1) * (Math.min(width - 1, x + r) - Math.max(0, x - r) + 1);

export function smoothLuma(luma: Int32Array, width: number, height: number, r: number, scratch = new LayerScratch()): Int32Array {
  const n = luma.length;
  const rows = scratch.float("nrRows", n);
  const squares = scratch.float("nrSquares", n);
  for (let i = 0; i < n; i += 1) squares[i] = luma[i]! * luma[i]!;
  const squareSums = windowSums(squares, width, height, r, rows, squares);
  const sums = windowSums(luma, width, height, r, rows, scratch.float("nrSums", n));
  const aq = scratch.int("nrA", n);
  const bq = scratch.int("nrB", n);
  for (let y = 0, i = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1, i += 1) {
      const count = windowCount(x, y, width, height, r);
      const mean = sums[i]! / count;
      const variance = Math.max(0, squareSums[i]! / count - mean * mean);
      aq[i] = Math.round((variance / (variance + NR_EPS)) * NR_A_SCALE);
      bq[i] = Math.round(mean * (1 - aq[i]! / NR_A_SCALE));
    }
  const aSums = windowSums(aq, width, height, r, rows, sums);
  const bSums = windowSums(bq, width, height, r, rows, squares);
  const out = scratch.int("nr", n);
  for (let y = 0, i = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1, i += 1) out[i] = Math.round(((aSums[i]! / NR_A_SCALE) * luma[i]! + bSums[i]!) / windowCount(x, y, width, height, r));
  return out;
}

export type Region = { left: number; top: number; width: number; height: number };

export type FineLayers = Region & {
  margin: number;
  luma: Int32Array;
  texture: Int32Array | null;
  sharp: Int32Array | null;
  nr: Int32Array | null;
  cbBlur: Int32Array | null;
  crBlur: Int32Array | null;
};

export const fineMargin = (needs: EditNeeds, radii: LayerRadii): number =>
  Math.max(
    0,
    needs.texture ? blurSupport(radii.texture) : 0,
    needs.sharp ? blurSupport(radii.sharp) : 0,
    needs.nr ? 2 * radii.nr : 0,
    needs.chromaNr ? blurSupport(radii.chroma) : 0,
  );

export function fineLayersOf(source: Pixels, region: Region, needs: EditNeeds, radii: LayerRadii, scratch = new LayerScratch()): FineLayers {
  const { left, top, width, height } = region;
  const { data, channels } = source;
  const n = width * height;
  const lumaBuf = scratch.int("luma", n);
  const chromaNr = needs.chromaNr && radii.chroma >= NO_BLUR_SIGMA;
  const cb = chromaNr ? scratch.int("cb", n) : null;
  const cr = chromaNr ? scratch.int("cr", n) : null;
  for (let y = 0; y < height; y += 1)
    for (let x = 0, at = ((top + y) * source.width + left) * channels; x < width; x += 1, at += channels) {
      const i = y * width + x;
      const l = lumaQ(data[at]!, data[at + 1]!, data[at + 2]!);
      lumaBuf[i] = l;
      if (cb && cr) {
        cb[i] = 10_000 * data[at + 2]! - l;
        cr[i] = 10_000 * data[at]! - l;
      }
    }
  const blur = (name: string, from: Int32Array, sigma: number) =>
    blurInt(from, width, height, sigma, scratch.int(name, n), scratch.int("blurTemp", n));
  const blurred = (name: string, on: boolean, sigma: number) => (on && sigma >= NO_BLUR_SIGMA ? blur(name, lumaBuf, sigma) : null);
  return {
    ...region,
    margin: fineMargin(needs, radii),
    luma: lumaBuf,
    texture: blurred("texture", needs.texture, radii.texture),
    sharp: blurred("sharp", needs.sharp, radii.sharp),
    nr: needs.nr ? smoothLuma(lumaBuf, width, height, radii.nr, scratch) : null,
    cbBlur: cb ? blur("cbBlur", cb, radii.chroma) : null,
    crBlur: cr ? blur("crBlur", cr, radii.chroma) : null,
  };
}
