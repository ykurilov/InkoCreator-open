import { bilinear, bilinearAxis, boxMeanInto, clamp01, downscalePlanes, smooth01, type BilinearAxis, type Region } from "./layers.ts";
import type { MaskWeights } from "./pixel.ts";
import type { AreaMaskImage, Pixels } from "./pixels.ts";
import type { BrushStroke, Mask, MaskPart } from "./recipe.ts";

// Выделения в движке: вес 0–1 в каждой точке картинки (кисть, градиенты, маска нейросети с подтяжкой к краям).

const MIN_SOFT_PX = 1;
const STROKE_STEP = 0.25;
const BRUSH_CELLS = 64;
const AI_RADIUS_SHARE = 1 / 256;
const AI_MIN_CONTRAST = 0.04;
const AI_SOFT_FROM = 0.2;
const AI_SOFT_RANGE = 0.6;

export type AreaMaskImages = Readonly<Record<string, AreaMaskImage | undefined>>;
type Op = MaskPart["op"];
type BrushGroup = { stroke: number; full: boolean; segments: number[] };
type PreparedStroke = { points: Float64Array; radius: number; inner: number; soft: number; flow: number; erase: boolean };

type PreparedPart =
  | { kind: "linear"; op: Op; x0: number; y0: number; dx: number; dy: number }
  | { kind: "radial"; op: Op; cx: number; cy: number; cos: number; sin: number; rx: number; ry: number; inner: number; soft: number; inside: boolean }
  | { kind: "brush"; op: Op; strokes: PreparedStroke[]; cell: number; cols: number; cells: BrushGroup[][] }
  | { kind: "ai"; op: Op; invert: boolean; area: AreaPlanes }
  | { kind: "empty"; op: Op };

type AreaPlanes = { width: number; height: number; mask: Float32Array; share: Float32Array; inside: Float32Array[]; outside: Float32Array[] };
export type PreparedMask = { invert: boolean; parts: PreparedPart[] };
export type PreparedMasks = { width: number; height: number; masks: PreparedMask[] };

export type PlaneAllocator = (n: number) => Float32Array;
const ownPlane: PlaneAllocator = (n) => new Float32Array(n);

export function prepareMasks(masks: readonly Mask[], source: Pixels, areas: AreaMaskImages, newPlane: PlaneAllocator = ownPlane): PreparedMasks {
  const { width: W, height: H } = source;
  const long = Math.max(W, H);
  const areaCache = new Map<string, AreaPlanes>();
  const part = (input: MaskPart): PreparedPart => {
    const op = input.op;
    switch (input.kind) {
      case "linear": {
        const x0 = input.from.x * W;
        const y0 = input.from.y * H;
        const dx = input.to.x * W - x0;
        const dy = input.to.y * H - y0;
        const length2 = dx * dx + dy * dy;
        return length2 === 0 ? { kind: "empty", op } : { kind: "linear", op, x0, y0, dx: dx / length2, dy: dy / length2 };
      }
      case "radial": {
        const rx = input.rx * long;
        const ry = input.ry * long;
        if (!(rx > 0 && ry > 0)) return { kind: "empty", op };
        const soft = Math.min(1, Math.max(input.feather / 100, MIN_SOFT_PX / Math.min(rx, ry)));
        const angle = (input.angle * Math.PI) / 180;
        return { kind: "radial", op, cx: input.center.x * W, cy: input.center.y * H, cos: Math.cos(angle), sin: Math.sin(angle), rx, ry, inner: 1 - soft, soft, inside: input.inside };
      }
      case "brush":
        return brushPart(op, input.strokes, W, H);
      case "ai": {
        const image = areas[input.maskId];
        if (!image || image.width < 1 || image.height < 1) return { kind: "empty", op };
        let area = areaCache.get(input.maskId);
        if (!area) areaCache.set(input.maskId, (area = areaPlanes(image, source, newPlane)));
        return { kind: "ai", op, invert: (input.area as string) === "background", area };
      }
    }
  };
  return { width: W, height: H, masks: masks.map((mask) => ({ invert: mask.invert === true, parts: mask.parts.map(part) })) };
}

function brushPart(op: Op, strokes: readonly BrushStroke[], W: number, H: number): PreparedPart {
  const long = Math.max(W, H);
  const cell = Math.max(8, Math.ceil(long / BRUSH_CELLS));
  const cols = Math.ceil(W / cell);
  const rows = Math.ceil(H / cell);
  const cells: BrushGroup[][] = Array.from({ length: cols * rows }, () => []);
  const prepared: PreparedStroke[] = [];
  for (const stroke of strokes) {
    const radius = (stroke.size * long) / 2;
    const soft = Math.min(radius, Math.max((radius * stroke.feather) / 100, MIN_SOFT_PX));
    const kept: number[] = [];
    const step = radius * STROKE_STEP;
    for (let i = 0; i < stroke.points.length; i += 2) {
      const x = stroke.points[i]! * W;
      const y = stroke.points[i + 1]! * H;
      const last = kept.length;
      const isEnd = i + 2 >= stroke.points.length;
      if (last && Math.hypot(x - kept[last - 2]!, y - kept[last - 1]!) < step) {
        if (isEnd && last > 2) {
          kept[last - 2] = x;
          kept[last - 1] = y;
        }
        continue;
      }
      kept.push(x, y);
    }
    const points = Float64Array.from(kept);
    const index = prepared.length;
    const inner = radius - soft;
    prepared.push({ points, radius, inner, soft, flow: stroke.flow / 100, erase: stroke.erase === true });
    const segments = Math.max(1, points.length / 2 - 1);
    const touched = new Map<number, BrushGroup>();
    for (let s = 0; s < segments; s += 1) {
      const ax = points[s * 2]!;
      const ay = points[s * 2 + 1]!;
      const bx = points.length > 2 ? points[s * 2 + 2]! : ax;
      const by = points.length > 2 ? points[s * 2 + 3]! : ay;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - radius) / cell));
      const c1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + radius) / cell));
      const r0 = Math.max(0, Math.floor((Math.min(ay, by) - radius) / cell));
      const r1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + radius) / cell));
      for (let r = r0; r <= r1; r += 1)
        for (let c = c0; c <= c1; c += 1) {
          const at = r * cols + c;
          let group = touched.get(at);
          if (group?.full) continue;
          if (!group) {
            group = { stroke: index, full: false, segments: [] };
            touched.set(at, group);
            cells[at]!.push(group);
          }
          const x0 = c * cell;
          const y0 = r * cell;
          const x1 = Math.min(W, x0 + cell);
          const y1 = Math.min(H, y0 + cell);
          const inside = (x: number, y: number) => segmentDistance(x, y, ax, ay, bx, by) <= inner;
          if (inner > 0 && inside(x0, y0) && inside(x1, y0) && inside(x0, y1) && inside(x1, y1)) {
            group.full = true;
            group.segments = [];
          } else group.segments.push(s);
        }
    }
  }
  return { kind: "brush", op, strokes: prepared, cell, cols, cells };
}

function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 > 0 ? clamp01(((px - ax) * dx + (py - ay) * dy) / length2) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function areaPlanes(image: AreaMaskImage, source: Pixels, newPlane: PlaneAllocator): AreaPlanes {
  const { width, height } = image;
  const n = width * height;
  const r = Math.max(1, Math.round(Math.max(width, height) * AI_RADIUS_SHARE));
  const colors = downscalePlanes(source, width, height, "srgb");
  const mask = newPlane(n);
  const sure = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    mask[i] = image.data[i]! / 255;
    sure[i] = image.data[i]! >= 128 ? 1 : 0;
  }
  const sum = new Float64Array((width + 1) * (height + 1));
  const inC = new Float64Array(n);
  const outC = new Float64Array(n);
  const inside: Float32Array[] = [];
  const outside: Float32Array[] = [];
  for (const color of colors) {
    for (let i = 0; i < n; i += 1) {
      inC[i] = color[i]! * sure[i]!;
      outC[i] = color[i]! * (1 - sure[i]!);
    }
    inside.push(boxMeanInto(inC, width, height, r, newPlane(n), sum));
    outside.push(boxMeanInto(outC, width, height, r, newPlane(n), sum));
  }
  return { width, height, mask, share: boxMeanInto(sure, width, height, r, newPlane(n), sum), inside, outside };
}

type CachedAxis = BilinearAxis & { sx0: number; n: number };
type RowScratch = { part: Float32Array; mask: Float32Array; axes: Map<AreaPlanes, CachedAxis> };

function partRow(part: PreparedPart, source: Pixels, sy: number, sx0: number, n: number, out: Float32Array, scratch: RowScratch) {
  const py = sy + 0.5;
  switch (part.kind) {
    case "empty":
      out.fill(0, 0, n);
      return;
    case "linear":
      for (let i = 0; i < n; i += 1) out[i] = 1 - smooth01((sx0 + i + 0.5 - part.x0) * part.dx + (py - part.y0) * part.dy);
      return;
    case "radial": {
      const dy = py - part.cy;
      for (let i = 0; i < n; i += 1) {
        const dx = sx0 + i + 0.5 - part.cx;
        const d = Math.hypot((dx * part.cos + dy * part.sin) / part.rx, (dy * part.cos - dx * part.sin) / part.ry);
        const w = d <= part.inner ? 1 : d >= 1 ? 0 : 1 - smooth01((d - part.inner) / part.soft);
        out[i] = part.inside ? w : 1 - w;
      }
      return;
    }
    case "brush":
      brushRow(part, sy, sx0, n, out);
      return;
    case "ai":
      areaRow(part.area, source, sy, sx0, n, out, part.invert, scratch);
      return;
  }
}

function brushRow(part: Extract<PreparedPart, { kind: "brush" }>, sy: number, sx0: number, n: number, out: Float32Array) {
  const { strokes, cell, cols } = part;
  const py = sy + 0.5;
  const row = Math.floor(sy / cell) * cols;
  for (let i = 0; i < n; i += 1) {
    const px = sx0 + i + 0.5;
    let w = 0;
    for (const group of part.cells[row + Math.floor((sx0 + i) / cell)]!) {
      const stroke = strokes[group.stroke]!;
      let cover = group.full ? 1 : 0;
      if (!group.full) {
        const p = stroke.points;
        const single = p.length <= 2;
        for (const s of group.segments) {
          const ax = p[s * 2]!;
          const ay = p[s * 2 + 1]!;
          const d = single ? Math.hypot(px - ax, py - ay) : segmentDistance(px, py, ax, ay, p[s * 2 + 2]!, p[s * 2 + 3]!);
          const c = d <= stroke.inner ? 1 : d >= stroke.radius ? 0 : 1 - smooth01((d - stroke.inner) / stroke.soft);
          if (c > cover) cover = c;
          if (cover >= 1) break;
        }
      }
      if (cover <= 0) continue;
      cover *= stroke.flow;
      w = stroke.erase ? w * (1 - cover) : w + cover * (1 - w);
    }
    out[i] = w;
  }
}

function areaRow(area: AreaPlanes, source: Pixels, sy: number, sx0: number, n: number, out: Float32Array, invert: boolean, scratch: RowScratch) {
  const { width: mw, height: mh, mask, share, inside, outside } = area;
  const W = source.width;
  let axis = scratch.axes.get(area);
  if (!axis || axis.sx0 !== sx0 || axis.n < n) scratch.axes.set(area, (axis = { ...bilinearAxis(sx0, mw, W, n), sx0, n }));
  const { i0: cols0, i1: cols1, f: colsF } = axis;
  const v = Math.min(mh - 1, Math.max(0, ((sy + 0.5) * mh) / source.height - 0.5));
  const j0 = Math.floor(v);
  const r0 = j0 * mw;
  const r1 = Math.min(mh - 1, j0 + 1) * mw;
  const fv = v - j0;
  const { data, channels } = source;
  const [inR, inG, inB] = inside as [Float32Array, Float32Array, Float32Array];
  const [outR, outG, outB] = outside as [Float32Array, Float32Array, Float32Array];
  const minContrast2 = AI_MIN_CONTRAST * AI_MIN_CONTRAST * 3;
  for (let i = 0; i < n; i += 1) {
    const i0 = cols0[i]!;
    const i1 = cols1[i]!;
    const fu = colsF[i]!;
    let w = bilinear(mask, r0, r1, i0, i1, fu, fv);
    const s = bilinear(share, r0, r1, i0, i1, fu, fv);
    if (s > 1e-6 && s < 1 - 1e-6) {
      const at = (sy * W + sx0 + i) * channels;
      const oR = bilinear(outR, r0, r1, i0, i1, fu, fv) / (1 - s);
      const oG = bilinear(outG, r0, r1, i0, i1, fu, fv) / (1 - s);
      const oB = bilinear(outB, r0, r1, i0, i1, fu, fv) / (1 - s);
      const eR = bilinear(inR, r0, r1, i0, i1, fu, fv) / s - oR;
      const eG = bilinear(inG, r0, r1, i0, i1, fu, fv) / s - oG;
      const eB = bilinear(inB, r0, r1, i0, i1, fu, fv) / s - oB;
      const along = (data[at]! / 255 - oR) * eR + (data[at + 1]! / 255 - oG) * eG + (data[at + 2]! / 255 - oB) * eB;
      const length = eR * eR + eG * eG + eB * eB;
      if (length >= minContrast2) w = smooth01((along / length - AI_SOFT_FROM) / AI_SOFT_RANGE);
    }
    out[i] = invert ? 1 - w : w;
  }
}

function fillRow(prepared: PreparedMasks, source: Pixels, sy: number, sx0: number, n: number, out: Float32Array, scratch: RowScratch) {
  const count = prepared.masks.length;
  const { part: partW, mask: maskW } = scratch;
  for (let k = 0; k < count; k += 1) {
    const mask = prepared.masks[k]!;
    maskW.fill(0, 0, n);
    for (let p = 0; p < mask.parts.length; p += 1) {
      const part = mask.parts[p]!;
      partRow(part, source, sy, sx0, n, partW, scratch);
      const op = p === 0 ? "add" : part.op;
      for (let i = 0; i < n; i += 1) {
        const c = partW[i]!;
        const w = maskW[i]!;
        maskW[i] = op === "add" ? (c > w ? c : w) : op === "subtract" ? w * (1 - c) : w * c;
      }
    }
    for (let i = 0; i < n; i += 1) out[i * count + k] = mask.invert ? 1 - maskW[i]! : maskW[i]!;
  }
}

const scratchOf = (n: number): RowScratch => ({ part: new Float32Array(n), mask: new Float32Array(n), axes: new Map() });

export function maskWeightsOf(prepared: PreparedMasks, source: Pixels, frame: Region): MaskWeights {
  const scratch = scratchOf(frame.width);
  return (row, out) => fillRow(prepared, source, frame.top + row, frame.left, frame.width, out, scratch);
}

export function maskPlanes(prepared: PreparedMasks, source: Pixels): Float32Array {
  const count = prepared.masks.length;
  const W = source.width;
  const out = new Float32Array(W * source.height * count);
  const scratch = scratchOf(W);
  const row = new Float32Array(W * count);
  for (let y = 0; y < source.height; y += 1) {
    fillRow(prepared, source, y, 0, W, row, scratch);
    out.set(row, y * W * count);
  }
  return out;
}
