// Подтяжка маски нейросети к краям картинки-ориентира.
import type { AreaMaskImage } from "@shared/photo-edit/pixels";

export type GuideImage = { data: Uint8Array | Uint8ClampedArray; width: number; height: number; channels: 1 | 3 };
const MIN_CONTRAST = 0.04;

export function resizeMask(mask: AreaMaskImage, width: number, height: number): AreaMaskImage {
  if (mask.width === width && mask.height === height) return { data: Uint8Array.from(mask.data), width, height };
  const out = new Uint8Array(width * height), sx = mask.width / width, sy = mask.height / height;
  for (let y = 0; y < height; y += 1) {
    const fy = Math.min(Math.max((y + 0.5) * sy - 0.5, 0), mask.height - 1);
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, mask.height - 1), ty = fy - y0;
    for (let x = 0; x < width; x += 1) {
      const fx = Math.min(Math.max((x + 0.5) * sx - 0.5, 0), mask.width - 1);
      const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, mask.width - 1), tx = fx - x0;
      const top = mask.data[y0 * mask.width + x0]! * (1 - tx) + mask.data[y0 * mask.width + x1]! * tx;
      const bot = mask.data[y1 * mask.width + x0]! * (1 - tx) + mask.data[y1 * mask.width + x1]! * tx;
      out[y * width + x] = Math.round(top * (1 - ty) + bot * ty);
    }
  }
  return { data: out, width, height };
}

function boxMean(src: Float64Array, width: number, height: number, r: number): Float64Array {
  const stride = width + 1, sum = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      row += src[y * width + x]!;
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1]! + row;
    }
  }
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r), y1 = Math.min(height, y + r + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r), x1 = Math.min(width, x + r + 1);
      out[y * width + x] = (sum[y1 * stride + x1]! - sum[y0 * stride + x1]! - sum[y1 * stride + x0]! + sum[y0 * stride + x0]!) / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

export function refineToGuide(coarse: AreaMaskImage, guide: GuideImage, radius = Math.max(4, Math.round(Math.max(guide.width, guide.height) / 32))): AreaMaskImage {
  const { width, height, channels } = guide, n = width * height;
  const p = resizeMask(coarse, width, height).data;
  const inside = Float64Array.from(p, (v) => (v >= 128 ? 1 : 0));
  const share = boxMean(inside, width, height, radius);
  const insideColor: Float64Array[] = [], outsideColor: Float64Array[] = [];
  for (let c = 0; c < channels; c += 1) {
    const inC = new Float64Array(n), outC = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const v = guide.data[i * channels + c]! / 255;
      inC[i] = v * inside[i]!;
      outC[i] = v * (1 - inside[i]!);
    }
    insideColor.push(boxMean(inC, width, height, radius));
    outsideColor.push(boxMean(outC, width, height, radius));
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const s = share[i]!;
    if (s <= 0 || s >= 1) { out[i] = p[i]!; continue; }
    let along = 0, length = 0;
    for (let c = 0; c < channels; c += 1) {
      const mOut = outsideColor[c]![i]! / (1 - s), d = insideColor[c]![i]! / s - mOut;
      along += (guide.data[i * channels + c]! / 255 - mOut) * d;
      length += d * d;
    }
    if (length < MIN_CONTRAST * MIN_CONTRAST * channels) { out[i] = p[i]!; continue; }
    const t = Math.min(Math.max(along / length, 0), 1);
    const u = Math.min(Math.max((t - 0.2) / 0.6, 0), 1);
    out[i] = Math.round(u * u * (3 - 2 * u) * 255);
  }
  return { data: out, width, height };
}

export function maskShare(mask: AreaMaskImage): number {
  let total = 0;
  for (let i = 0; i < mask.data.length; i += 1) total += mask.data[i]!;
  return mask.data.length === 0 ? 0 : total / (mask.data.length * 255);
}
