import { attrOf, serializeSvg, type LayerEdits, type SvgElement, type SvgLayer, type SvgNode } from "@shared/svg-layers";
import { isLayerHidden } from "./edits";
import { framedRoot } from "./frame";

export type View = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };
export type HitMap = { width: number; height: number; alpha: Uint8Array; view: View; bounds: View | null };

const SOLID_ALPHA = 64;
const FAINT_ALPHA = 8;
const MAP_LONG_SIDE = 640;

const positiveNum = (value: string | undefined) => {
  const n = value === undefined ? Number.NaN : Number.parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function viewOf(root: SvgElement): View | null {
  const box = attrOf(root, "viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (box?.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0) return { x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! };
  const width = positiveNum(attrOf(root, "width"));
  const height = positiveNum(attrOf(root, "height"));
  return width && height ? { x: 0, y: 0, width, height } : null;
}

export function mapSizeOf(view: View): { width: number; height: number } {
  const scale = MAP_LONG_SIDE / Math.max(view.width, view.height);
  return { width: Math.max(1, Math.round(view.width * scale)), height: Math.max(1, Math.round(view.height * scale)) };
}

export function hitTree(root: SvgElement, layers: SvgLayer[], key: string, size: { width: number; height: number }): SvgElement {
  const view = viewOf(root);
  const others = new Set(layers.map((layer) => layer.key).filter((other) => other !== key));
  const visit = (element: SvgElement, path: string): SvgElement => {
    let index = -1;
    const children = element.children.flatMap((node): SvgNode[] => {
      if (node.type === "text") return [node];
      const childKey = path ? `${path}.${++index}` : String(++index);
      if (others.has(childKey)) return [];
      return [key === childKey || key.startsWith(`${childKey}.`) ? visit(node, childKey) : node];
    });
    return { ...element, children };
  };
  const tree = framedRoot(visit(root, ""), size);
  const attrs = tree.attrs.filter(([name]) => name !== "viewBox" && name !== "preserveAspectRatio");
  if (view) attrs.push(["viewBox", `${view.x} ${view.y} ${view.width} ${view.height}`]);
  attrs.push(["preserveAspectRatio", "none"]);
  return { ...tree, attrs };
}

export function hitMapOf(alpha: Uint8Array, width: number, height: number, view: View): HitMap {
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x]! < FAINT_ALPHA) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  const sx = view.width / width;
  const sy = view.height / height;
  const bounds = right < 0 ? null : { x: view.x + left * sx, y: view.y + top * sy, width: (right - left + 1) * sx, height: (bottom - top + 1) * sy };
  return { width, height, alpha, view, bounds };
}

export function alphaNear(map: HitMap, point: Point, radius: number): number {
  const sx = map.width / map.view.width;
  const sy = map.height / map.view.height;
  const cx = (point.x - map.view.x) * sx;
  const cy = (point.y - map.view.y) * sy;
  const rx = radius * sx;
  const ry = radius * sy;
  let best = 0;
  for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(map.height - 1, Math.floor(cy + ry)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(map.width - 1, Math.floor(cx + rx)); x++) {
      const dx = rx > 0 ? (x + 0.5 - cx) / rx : 0;
      const dy = ry > 0 ? (y + 0.5 - cy) / ry : 0;
      if ((rx > 0 || ry > 0) && dx * dx + dy * dy > 1.5) continue;
      best = Math.max(best, map.alpha[y * map.width + x]!);
    }
  }
  return best;
}

type PickInput = {
  layers: SvgLayer[];
  maps: ReadonlyMap<string, HitMap | null>;
  edits: LayerEdits;
  point: Point;
  radius: number;
  fallback: (layer: SvgLayer) => boolean;
  offsetOf?: (layer: SvgLayer, move: Point) => Point;
};

function visibility({ maps, edits, point, radius, fallback, offsetOf }: PickInput, layer: SvgLayer): number | boolean {
  const map = maps.get(layer.key);
  if (!map) return fallback(layer);
  const move = edits.moves[layer.key] ?? { x: 0, y: 0 };
  const offset = offsetOf ? offsetOf(layer, move) : move;
  return alphaNear(map, { x: point.x - offset.x, y: point.y - offset.y }, radius);
}

export function layerVisibleAt(input: Omit<PickInput, "layers">, layer: SvgLayer): boolean {
  if (isLayerHidden(input.edits, layer)) return false;
  const seen = visibility({ ...input, layers: [] }, layer);
  return seen === true || (typeof seen === "number" && seen >= FAINT_ALPHA);
}

export function pickLayer(input: PickInput): SvgLayer | null {
  let faint: SvgLayer | null = null;
  for (let index = input.layers.length - 1; index >= 0; index--) {
    const layer = input.layers[index]!;
    if (isLayerHidden(input.edits, layer)) continue;
    const seen = visibility(input, layer);
    if (seen === true || (typeof seen === "number" && seen >= SOLID_ALPHA)) return layer;
    if (!faint && typeof seen === "number" && seen >= FAINT_ALPHA) faint = layer;
  }
  return faint;
}

export async function renderHitMap(root: SvgElement, layers: SvgLayer[], key: string): Promise<HitMap | null> {
  const view = viewOf(root);
  if (!view) return null;
  const size = mapSizeOf(view);
  const url = URL.createObjectURL(new Blob([serializeSvg(hitTree(root, layers, key, size))], { type: "image/svg+xml" }));
  try {
    const image = new Image(size.width, size.height);
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, size.width, size.height);
    const pixels = ctx.getImageData(0, 0, size.width, size.height).data;
    const alpha = new Uint8Array(size.width * size.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3]!;
    return hitMapOf(alpha, size.width, size.height, view);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
