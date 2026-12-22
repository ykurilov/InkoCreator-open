// Пиксели «Править кистью» — чистые функции над RGBA и маской 0/1 одного размера.
export type Rgba = { data: Uint8Array; width: number; height: number };

const GROW_LIMIT = 0.15;
const DIAGONAL = Math.SQRT2;
const CHANGE_THRESHOLD = 40;
const REDRAWN_SHARE = 0.3;
const SEAM_CELLS = 96;
const SEAM_RING = 2;
const RING_SHARE = 0.25;
const TONE_OUTLIER = 18;
const ALIGN_SIDE = 800;
const ALIGN_SEARCH = 0.005;
const ALIGN_FIT = 0.35;
const MARK = [255, 0, 0] as const;
const MARK_FILL = 0.45;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export function editMargins(width: number, height: number): { margin: number; feather: number; grow: number; outline: number } {
  const side = Math.min(width, height);
  const margin = Math.max(4, Math.round(side * 0.01));
  return { margin, feather: margin, grow: Math.max(1, Math.round(side * GROW_LIMIT)), outline: Math.max(2, Math.round(side * 0.004)) };
}

export function distanceToArea(mask: Uint8Array, width: number, height: number): Float32Array {
  const d = new Float32Array(width * height);
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : Infinity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let v = d[i]!;
      if (v === 0) continue;
      if (x > 0) v = Math.min(v, d[i - 1]! + 1);
      if (y > 0) {
        v = Math.min(v, d[i - width]! + 1);
        if (x > 0) v = Math.min(v, d[i - width - 1]! + DIAGONAL);
        if (x < width - 1) v = Math.min(v, d[i - width + 1]! + DIAGONAL);
      }
      d[i] = v;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      let v = d[i]!;
      if (v === 0) continue;
      if (x < width - 1) v = Math.min(v, d[i + 1]! + 1);
      if (y < height - 1) {
        v = Math.min(v, d[i + width]! + 1);
        if (x < width - 1) v = Math.min(v, d[i + width + 1]! + DIAGONAL);
        if (x > 0) v = Math.min(v, d[i + width - 1]! + DIAGONAL);
      }
      d[i] = v;
    }
  }
  return d;
}

function modelWeight(distance: number, margin: number, feather: number): number {
  if (distance <= margin) return 1;
  if (distance >= margin + feather) return 0;
  const t = (margin + feather - distance) / feather;
  return t * t * (3 - 2 * t);
}

function box3(image: Rgba, x: number, y: number, c: number): number {
  const { data, width, height } = image;
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const yy = y + dy;
    if (yy < 0 || yy >= height) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx;
      if (xx < 0 || xx >= width) continue;
      sum += data[(yy * width + xx) * 4 + c]!;
      n++;
    }
  }
  return sum / n;
}

function changedAt(original: Rgba, model: Rgba, i: number): boolean {
  const x = i % original.width, y = (i - x) / original.width;
  for (let c = 0; c < 3; c++) if (Math.abs(box3(original, x, y, c) - box3(model, x, y, c)) >= CHANGE_THRESHOLD) return true;
  return false;
}

export function grownArea(original: Rgba, model: Rgba, mask: Uint8Array): Uint8Array {
  const { width, height } = original;
  const limit = editMargins(width, height).grow;
  const toMask = distanceToArea(mask, width, height);
  const changed = new Uint8Array(width * height);
  let band = 0, bandChanged = 0;
  for (let i = 0; i < changed.length; i++) {
    const d = toMask[i]!;
    if (d === 0 || d > limit) continue;
    band++;
    if (changedAt(original, model, i)) { changed[i] = 1; bandChanged++; }
  }
  const area = Uint8Array.from(mask, (v) => (v ? 1 : 0));
  if (band === 0 || bandChanged > band * REDRAWN_SHARE) return area;
  const queue: number[] = [];
  for (let i = 0; i < area.length; i++) if (area[i]) queue.push(i);
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head]!, x = i % width, y = (i - x) / width;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        const j = yy * width + xx;
        if (!area[j] && changed[j]) { area[j] = 1; queue.push(j); }
      }
    }
  }
  return area;
}

type SeamGrid = { cell: number; gw: number; gh: number; ring: Uint8Array; area: Uint8Array };
type SeamField = { value: Float32Array; used: Uint8Array };

function seamGrid(distance: Float32Array, width: number, height: number, reach: number): SeamGrid {
  const cell = Math.max(4, Math.round(Math.min(width, height) / SEAM_CELLS));
  const band = SEAM_RING * cell, gw = Math.ceil(width / cell), gh = Math.ceil(height / cell);
  const ringCount = new Uint32Array(gw * gh), total = new Uint32Array(gw * gh), area = new Uint8Array(gw * gh);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const g = Math.floor(y / cell) * gw + Math.floor(x / cell);
      const d = distance[y * width + x]!;
      total[g]!++;
      if (d <= reach) area[g] = 1;
      else if (d <= reach + band) ringCount[g]!++;
    }
  return { cell, gw, gh, ring: Uint8Array.from(ringCount, (n, g) => (n > 0 && n >= total[g]! * RING_SHARE ? 1 : 0)), area };
}

/** Гармоническое продолжение (SOR) из known-клеток в остальные клетки ring∪area. */
function solveMembrane(grid: SeamGrid, known: Uint8Array, value: Float32Array, channels: number, init: readonly number[]): SeamField {
  const { gw, gh } = grid, n = gw * gh;
  const unknown = new Uint8Array(n);
  for (let g = 0; g < n; g++) {
    if (known[g] || !(grid.ring[g] || grid.area[g])) continue;
    unknown[g] = 1;
    for (let c = 0; c < channels; c++) value[g * channels + c] = init[c]!;
  }
  const omega = 1.9;
  for (let iter = 0; iter < 5000; iter++) {
    let change = 0;
    for (let g = 0; g < n; g++) {
      if (!unknown[g]) continue;
      const gx = g % gw, gy = (g - gx) / gw;
      let m = 0;
      const sums = [0, 0, 0];
      for (const j of [gx > 0 ? g - 1 : -1, gx < gw - 1 ? g + 1 : -1, gy > 0 ? g - gw : -1, gy < gh - 1 ? g + gw : -1]) {
        if (j < 0 || !(known[j] || unknown[j])) continue;
        m++;
        for (let c = 0; c < channels; c++) sums[c]! += value[j * channels + c]!;
      }
      if (m === 0) continue;
      for (let c = 0; c < channels; c++) {
        const k = g * channels + c;
        const next = value[k]! + omega * (sums[c]! / m - value[k]!);
        change = Math.max(change, Math.abs(next - value[k]!));
        value[k] = next;
      }
    }
    if (change < 0.005) break;
  }
  return { value, used: Uint8Array.from(known, (k, g) => k | unknown[g]!) };
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function sampleGrid(grid: SeamGrid, field: SeamField, channels: number, x: number, y: number, out: number[]): void {
  const { cell, gw, gh } = grid;
  const fx = clamp((x + 0.5) / cell - 0.5, 0, gw - 1), fy = clamp((y + 0.5) / cell - 0.5, 0, gh - 1);
  const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(x0 + 1, gw - 1), y1 = Math.min(y0 + 1, gh - 1);
  const tx = fx - x0, ty = fy - y0;
  const g00 = y0 * gw + x0, g01 = y0 * gw + x1, g10 = y1 * gw + x0, g11 = y1 * gw + x1;
  const { used, value } = field;
  const w00 = used[g00] ? (1 - tx) * (1 - ty) : 0, w01 = used[g01] ? tx * (1 - ty) : 0;
  const w10 = used[g10] ? (1 - tx) * ty : 0, w11 = used[g11] ? tx * ty : 0;
  const ws = w00 + w01 + w10 + w11;
  for (let c = 0; c < channels; c++) {
    out[c] = ws > 0
      ? (value[g00 * channels + c]! * w00 + value[g01 * channels + c]! * w01 + value[g10 * channels + c]! * w10 + value[g11 * channels + c]! * w11) / ws
      : 0;
  }
}

function grayOf(image: Rgba, step: number): { gray: Float32Array; width: number; height: number } {
  const { data, width, height } = image;
  const w = Math.floor(width / step), h = Math.floor(height / step), gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < step; dy++)
        for (let dx = 0; dx < step; dx++) {
          const i = ((y * step + dy) * width + x * step + dx) * 4;
          s += 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
        }
      gray[y * w + x] = s / (step * step);
    }
  return { gray, width: w, height: h };
}

function alignment(original: Rgba, model: Rgba, distance: Float32Array, reach: number, grid: SeamGrid): SeamField | null {
  const { width, height } = original, { cell, gw, gh } = grid, n = gw * gh;
  const step = Math.max(1, Math.round(Math.min(width, height) / ALIGN_SIDE));
  const { gray: go, width: sw, height: sh } = grayOf(original, step);
  const { gray: gm } = grayOf(model, step);
  const search = Math.max(3, Math.ceil((Math.min(width, height) * ALIGN_SEARCH) / step));
  const half = Math.max(4, Math.round(cell / step)), side = 2 * search + 1;
  const value = new Float32Array(n * 2), known = new Uint8Array(n), errs = new Float64Array(side * side);
  const xs: number[] = [];
  const at = (dx: number, dy: number) => errs[(dy + search) * side + dx + search]!;

  for (let g = 0; g < n; g++) {
    if (!grid.ring[g]) continue;
    const cx = Math.round(((g % gw) * cell + cell / 2) / step);
    const cy = Math.round((Math.floor(g / gw) * cell + cell / 2) / step);
    xs.length = 0;
    for (let y = Math.max(cy - half, search); y < Math.min(cy + half, sh - search); y++)
      for (let x = Math.max(cx - half, search); x < Math.min(cx + half, sw - search); x++)
        if (distance[(y * step + (step >> 1)) * width + x * step + (step >> 1)]! > reach) xs.push(y * sw + x);
    const count = xs.length;
    if (count < half * half) continue;
    let so = 0, soo = 0;
    for (const i of xs) { so += go[i]!; soo += go[i]! * go[i]!; }
    const varo = soo - (so * so) / count;
    if (varo / count < 20) continue;
    let best = Infinity, bx = 0, by = 0;
    for (let dy = -search; dy <= search; dy++)
      for (let dx = -search; dx <= search; dx++) {
        const off = dy * sw + dx;
        let sm = 0, smm = 0, som = 0;
        for (const i of xs) { const m = gm[i + off]!; sm += m; smm += m * m; som += go[i]! * m; }
        const e = Math.max(0, varo + (smm - (sm * sm) / count) - 2 * (som - (so * sm) / count));
        errs[(dy + search) * side + dx + search] = e;
        if (e < best) [best, bx, by] = [e, dx, dy];
      }
    if (best > varo * ALIGN_FIT) continue;
    let sx = bx, sy = by;
    if (Math.abs(bx) < search) {
      const [l, c, r] = [at(bx - 1, by), at(bx, by), at(bx + 1, by)];
      if (l - 2 * c + r > 0) sx += (l - r) / (2 * (l - 2 * c + r));
    }
    if (Math.abs(by) < search) {
      const [u, c, d] = [at(bx, by - 1), at(bx, by), at(bx, by + 1)];
      if (u - 2 * c + d > 0) sy += (u - d) / (2 * (u - 2 * c + d));
    }
    if (at(0, 0) <= best * 1.05 + varo * 1e-6) [sx, sy] = [0, 0];
    known[g] = 1;
    value[g * 2] = sx * step;
    value[g * 2 + 1] = sy * step;
  }

  const list = [...known.keys()].filter((g) => known[g]);
  if (!list.length) return null;
  const mx = median(list.map((g) => value[g * 2]!)), my = median(list.map((g) => value[g * 2 + 1]!));
  for (const g of list) if (Math.hypot(value[g * 2]! - mx, value[g * 2 + 1]! - my) > (search * step) / 2) known[g] = 0;
  return solveMembrane(grid, known, value, 2, [mx, my]);
}

function warped(model: Rgba, distance: Float32Array, limit: number, grid: SeamGrid, field: SeamField): Rgba {
  const { width, height } = model, data = Uint8Array.from(model.data), shift = [0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (distance[i]! > limit) continue;
      sampleGrid(grid, field, 2, x, y, shift);
      const sx = clamp(x + shift[0]!, 0, width - 1), sy = clamp(y + shift[1]!, 0, height - 1);
      const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
      const tx = sx - x0, ty = sy - y0;
      for (let c = 0; c < 4; c++) {
        const top = model.data[(y0 * width + x0) * 4 + c]! * (1 - tx) + model.data[(y0 * width + x1) * 4 + c]! * tx;
        const bot = model.data[(y1 * width + x0) * 4 + c]! * (1 - tx) + model.data[(y1 * width + x1) * 4 + c]! * tx;
        data[i * 4 + c] = Math.round(top * (1 - ty) + bot * ty);
      }
    }
  return { data, width, height };
}

function toneField(original: Rgba, model: Rgba, distance: Float32Array, reach: number, grid: SeamGrid): SeamField | null {
  const { width, height } = original, { cell, gw, gh } = grid, n = gw * gh, band = SEAM_RING * cell;
  const samples: number[][][] = Array.from({ length: n }, (_, g) => (grid.ring[g] ? [[], [], []] : []));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const g = Math.floor(y / cell) * gw + Math.floor(x / cell);
      if (!grid.ring[g]) continue;
      const i = y * width + x, d = distance[i]!;
      if (d <= reach || d > reach + band) continue;
      for (let c = 0; c < 3; c++) samples[g]![c]!.push(original.data[i * 4 + c]! - model.data[i * 4 + c]!);
    }
  const value = new Float32Array(n * 3), known = Uint8Array.from(grid.ring), list: number[] = [];
  for (let g = 0; g < n; g++) {
    if (!known[g]) continue;
    list.push(g);
    for (let c = 0; c < 3; c++) value[g * 3 + c] = median(samples[g]![c]!);
  }
  if (!list.length) return null;
  const center = [0, 1, 2].map((c) => median(list.map((g) => value[g * 3 + c]!)));
  for (const g of list) {
    if (Math.max(...[0, 1, 2].map((c) => Math.abs(value[g * 3 + c]! - center[c]!))) > TONE_OUTLIER) known[g] = 0;
  }
  return solveMembrane(grid, known, value, 3, center);
}

export function composeEdit(original: Rgba, model: Rgba, mask: Uint8Array, { grow = true }: { grow?: boolean } = {}): Rgba {
  const { width, height } = original;
  if (model.width !== width || model.height !== height) throw new Error("склейка: размеры не совпадают");
  const { margin, feather } = editMargins(width, height), reach = margin + feather;
  const distance = distanceToArea(grow ? grownArea(original, model, mask) : mask, width, height);
  const grid = seamGrid(distance, width, height, reach);
  const shift = alignment(original, model, distance, reach, grid);
  const fitted = shift ? warped(model, distance, reach + SEAM_RING * grid.cell, grid, shift) : model;
  const tone = toneField(original, fitted, distance, reach, grid);
  const data = Uint8Array.from(original.data), add = [0, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x, w = modelWeight(distance[i]!, margin, feather);
      if (w === 0) continue;
      if (tone) sampleGrid(grid, tone, 3, x, y, add);
      for (let c = 0; c < 4; c++) {
        const o = original.data[i * 4 + c]!;
        const m = c < 3 && tone ? clamp(fitted.data[i * 4 + c]! + add[c]!, 0, 255) : fitted.data[i * 4 + c]!;
        data[i * 4 + c] = Math.round(o + (m - o) * w);
      }
    }
  return { data, width, height };
}

export function markedCopy(original: Rgba, mask: Uint8Array): Rgba {
  const { width, height } = original, { outline } = editMargins(width, height);
  const toOutside = distanceToArea(Uint8Array.from(mask, (v) => (v ? 0 : 1)), width, height);
  const data = Uint8Array.from(original.data);
  for (let i = 0; i < width * height; i++) {
    if (!mask[i]) continue;
    const share = toOutside[i]! <= outline ? 1 : MARK_FILL;
    for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.round(original.data[i * 4 + c]! + (MARK[c]! - original.data[i * 4 + c]!) * share);
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

export function withBoxes(mask: Uint8Array, width: number, height: number, boxes: readonly { from: { x: number; y: number }; to: { x: number; y: number } }[]): Uint8Array {
  const out = Uint8Array.from(mask);
  for (const { from, to } of boxes) {
    const x0 = Math.max(0, Math.floor(Math.min(from.x, to.x) * width));
    const x1 = Math.min(width, Math.ceil(Math.max(from.x, to.x) * width));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, to.y) * height));
    const y1 = Math.min(height, Math.ceil(Math.max(from.y, to.y) * height));
    for (let y = y0; y < y1; y++) out.fill(1, y * width + x0, y * width + x1);
  }
  return out;
}
