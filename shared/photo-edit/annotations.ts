import { layoutText, type AnnotationFont } from "./annotation-text.ts";
import { clamp } from "./layers.ts";

// Пометки на картинке: стрелки, рамки, подписи поверх готовой правки.

export type AnnotationPoint = { x: number; y: number };

export const ANNOTATION_COLORS = [
  { id: "red", label: "Красный", hex: "#FF3B30" },
  { id: "yellow", label: "Жёлтый", hex: "#FFCC00" },
  { id: "green", label: "Зелёный", hex: "#34C759" },
  { id: "blue", label: "Синий", hex: "#0A84FF" },
  { id: "white", label: "Белый", hex: "#FFFFFF" },
  { id: "black", label: "Чёрный", hex: "#111111" },
] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number]["id"];
export const ANNOTATION_COLOR_IDS = ANNOTATION_COLORS.map((color) => color.id) as [AnnotationColor, ...AnnotationColor[]];

export type Annotation =
  | { id: string; kind: "arrow"; from: AnnotationPoint; to: AnnotationPoint; color: AnnotationColor; width: number }
  | { id: string; kind: "rect"; from: AnnotationPoint; to: AnnotationPoint; color: AnnotationColor; width: number }
  | { id: string; kind: "text"; at: AnnotationPoint; text: string; color: AnnotationColor; size: number };
export type AnnotationKind = Annotation["kind"];

export const MAX_ANNOTATIONS = 30;
export const MAX_TEXT_LENGTH = 200;
export const MAX_TEXT_LINES = 5;
export const LINE_WIDTH = { min: 0.0001, max: 0.05 } as const;
export const TEXT_SIZE = { min: 0.0005, max: 0.3 } as const;
const VISIBLE_PX = { line: 1, text: 6 } as const;

export function visibleMinimum(image: { width: number; height: number }): { width: number; size: number } {
  const long = Math.max(image.width, image.height, 1);
  const up = (px: number) => Math.ceil((px / long) * 100000) / 100000;
  return { width: up(VISIBLE_PX.line), size: up(VISIBLE_PX.text) };
}

export const LINE_STEPS = [
  { id: "thin", label: "Тонкая", share: 0.004 },
  { id: "medium", label: "Средняя", share: 0.008 },
  { id: "thick", label: "Толстая", share: 0.014 },
] as const;
export const TEXT_STEPS = [
  { id: "small", label: "Мелкий", share: 0.032 },
  { id: "medium", label: "Средний", share: 0.05 },
  { id: "large", label: "Крупный", share: 0.075 },
] as const;
export const LINE_STEP_IDS = LINE_STEPS.map((s) => s.id) as [(typeof LINE_STEPS)[number]["id"], ...(typeof LINE_STEPS)[number]["id"][]];
export const TEXT_STEP_IDS = TEXT_STEPS.map((s) => s.id) as [(typeof TEXT_STEPS)[number]["id"], ...(typeof TEXT_STEPS)[number]["id"][]];

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
const share = (value: number) => round(clamp(value, 0, 1), 4);
const COLOR_IDS: readonly string[] = ANNOTATION_COLOR_IDS;

const pointOf = (input: unknown): AnnotationPoint | null => {
  if (!input || typeof input !== "object") return null;
  const { x, y } = input as Record<string, unknown>;
  return isNumber(x) && isNumber(y) ? { x: share(x), y: share(y) } : null;
};

export const textLines = (input: string) => input.replace(/\r\n?/g, "\n").split("\n");

export function normalizeText(input: string): string {
  const lines = input
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[^\P{Cc}\n]/gu, "")
    .split("\n")
    .slice(0, MAX_TEXT_LINES);
  return [...lines.join("\n")].slice(0, MAX_TEXT_LENGTH).join("");
}

function normalizeAnnotation(input: unknown): Annotation | null {
  if (!input || typeof input !== "object") return null;
  const source = input as Record<string, unknown>;
  if (!COLOR_IDS.includes(source.color as string)) return null;
  const color = source.color as AnnotationColor;
  const id = typeof source.id === "string" && source.id ? source.id.slice(0, 40) : "";
  if (source.kind === "arrow" || source.kind === "rect") {
    const from = pointOf(source.from);
    const to = pointOf(source.to);
    if (!from || !to || !isNumber(source.width)) return null;
    const width = round(clamp(source.width, LINE_WIDTH.min, LINE_WIDTH.max), 5);
    if (source.kind === "arrow") return from.x === to.x && from.y === to.y ? null : { id, kind: "arrow", from, to, color, width };
    const box = { from: { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) }, to: { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y) } };
    return box.from.x === box.to.x || box.from.y === box.to.y ? null : { id, kind: "rect", ...box, color, width };
  }
  if (source.kind === "text") {
    const at = pointOf(source.at);
    if (!at || !isNumber(source.size) || typeof source.text !== "string") return null;
    const text = normalizeText(source.text);
    return text.trim() ? { id, kind: "text", at, text, color, size: round(clamp(source.size, TEXT_SIZE.min, TEXT_SIZE.max), 5) } : null;
  }
  return null;
}

export function normalizeAnnotations(input: unknown): Annotation[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out = input.map(normalizeAnnotation).filter((a): a is Annotation => a !== null).slice(0, MAX_ANNOTATIONS);
  const seen = new Set<string>();
  for (const [index, annotation] of out.entries()) {
    if (annotation.id && !seen.has(annotation.id)) {
      seen.add(annotation.id);
      continue;
    }
    const taken = new Set([...seen, ...out.map((a) => a.id)]);
    let n = index + 1;
    while (taken.has(`note-${n}`)) n += 1;
    annotation.id = `note-${n}`;
    seen.add(annotation.id);
  }
  return out.length ? out : undefined;
}

export const colorHex = (id: AnnotationColor) => ANNOTATION_COLORS.find((c) => c.id === id)?.hex ?? ANNOTATION_COLORS[0].hex;

export type AnnotationPath = {
  d: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  opacity?: number;
  join?: "round" | "miter";
  cap?: "round" | "butt";
};
export type ImageSize = { width: number; height: number };
export type Bounds = { left: number; top: number; right: number; bottom: number };

const num = (value: number) => String(round(value, 2));
const longSide = (image: ImageSize) => Math.max(image.width, image.height);
const toPx = (point: AnnotationPoint, image: ImageSize) => ({ x: point.x * image.width, y: point.y * image.height });
const padBounds = (b: Bounds, pad: number): Bounds => ({ left: b.left - pad, top: b.top - pad, right: b.right + pad, bottom: b.bottom + pad });

function rectCorners(annotation: Extract<Annotation, { kind: "rect" }>, image: ImageSize) {
  const from = toPx(annotation.from, image);
  const to = toPx(annotation.to, image);
  return { a: { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) }, b: { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y) } };
}

const HALO = 0.16;
const HEAD_LENGTH = 4.5;
const HEAD_HALF = 0.62;

function arrowGeometry(annotation: Extract<Annotation, { kind: "arrow" }>, image: ImageSize) {
  const from = toPx(annotation.from, image);
  const to = toPx(annotation.to, image);
  const width = annotation.width * longSide(image);
  const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const ux = (to.x - from.x) / length;
  const uy = (to.y - from.y) / length;
  const head = Math.min(Math.max(width * HEAD_LENGTH, width * 3), length * 0.4 + width * 1.5);
  const half = head * HEAD_HALF;
  const base = { x: to.x - ux * head, y: to.y - uy * head };
  const end = { x: to.x - ux * head * 0.7, y: to.y - uy * head * 0.7 };
  return { from, to, width, end, left: { x: base.x - uy * half, y: base.y + ux * half }, right: { x: base.x + uy * half, y: base.y - ux * half } };
}

type TextNote = Extract<Annotation, { kind: "text" }>;

export function textLayoutOf(annotation: TextNote, image: ImageSize, font: AnnotationFont | null) {
  if (!font) return null;
  const size = annotation.size * longSide(image);
  const origin = toPx(annotation.at, image);
  return { ...layoutText(annotation.text, size, font, origin), size, origin };
}

type Layout = NonNullable<ReturnType<typeof textLayoutOf>>;

function textPaths(annotation: TextNote, layout: Layout): AnnotationPath[] {
  if (!layout.d) return [];
  const dark = annotation.color === "black";
  return [
    { d: layout.d, stroke: dark ? "#FFFFFF" : "#000000", opacity: dark ? 0.85 : 0.6, strokeWidth: round(layout.size * HALO, 2), join: "round" },
    { d: layout.d, fill: colorHex(annotation.color) },
  ];
}

function textBounds(layout: Layout): Bounds {
  const box = { left: layout.origin.x, top: layout.origin.y, right: layout.origin.x + layout.width, bottom: layout.origin.y + layout.height };
  for (const g of layout.glyphs) {
    box.left = Math.min(box.left, g.left);
    box.top = Math.min(box.top, g.top);
    box.right = Math.max(box.right, g.right);
    box.bottom = Math.max(box.bottom, g.bottom);
  }
  return padBounds(box, (layout.size * HALO) / 2);
}

const textGlyphsOf = (layout: Layout) =>
  layout.glyphs.map(({ d, ...bounds }) => ({ d, bounds: padBounds(bounds, (layout.size * HALO) / 2) }));

export function textDrawing(annotation: TextNote, image: ImageSize, font: AnnotationFont | null) {
  const layout = textLayoutOf(annotation, image, font);
  return layout ? { bounds: textBounds(layout), paths: textPaths(annotation, layout), glyphs: textGlyphsOf(layout) } : null;
}

export function annotationPaths(annotation: Annotation, image: ImageSize, font: AnnotationFont | null): AnnotationPath[] {
  const hex = colorHex(annotation.color);
  if (annotation.kind === "arrow") {
    const g = arrowGeometry(annotation, image);
    return [
      { d: `M${num(g.from.x)} ${num(g.from.y)}L${num(g.end.x)} ${num(g.end.y)}`, stroke: hex, strokeWidth: round(g.width, 2), cap: "round" },
      { d: `M${num(g.to.x)} ${num(g.to.y)}L${num(g.left.x)} ${num(g.left.y)}L${num(g.right.x)} ${num(g.right.y)}Z`, fill: hex, join: "round" },
    ];
  }
  if (annotation.kind === "rect") {
    const { a, b } = rectCorners(annotation, image);
    return [{ d: `M${num(a.x)} ${num(a.y)}H${num(b.x)}V${num(b.y)}H${num(a.x)}Z`, stroke: hex, strokeWidth: round(annotation.width * longSide(image), 2), join: "miter" }];
  }
  const layout = textLayoutOf(annotation, image, font);
  return layout ? textPaths(annotation, layout) : [];
}

export function annotationBounds(annotation: Annotation, image: ImageSize, font: AnnotationFont | null): Bounds | null {
  if (annotation.kind === "text") {
    const layout = textLayoutOf(annotation, image, font);
    return layout ? textBounds(layout) : null;
  }
  if (annotation.kind === "rect") {
    const { a, b } = rectCorners(annotation, image);
    return padBounds({ left: a.x, top: a.y, right: b.x, bottom: b.y }, (annotation.width * longSide(image)) / 2);
  }
  const g = arrowGeometry(annotation, image);
  const xs = [g.from.x, g.to.x, g.left.x, g.right.x];
  const ys = [g.from.y, g.to.y, g.left.y, g.right.y];
  return padBounds({ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }, g.width / 2);
}

export function textGlyphs(annotation: TextNote, image: ImageSize, font: AnnotationFont | null): { d: string; bounds: Bounds }[] {
  const layout = textLayoutOf(annotation, image, font);
  return layout ? textGlyphsOf(layout) : [];
}

function segmentTouches(a: AnnotationPoint, b: AnnotationPoint, box: Bounds): boolean {
  let enter = 0;
  let leave = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x - box.left], [dx, box.right - a.x], [-dy, a.y - box.top], [dy, box.bottom - a.y]] as const) {
    if (p === 0) {
      if (q < 0) return false;
    } else if (p < 0) enter = Math.max(enter, q / p);
    else leave = Math.min(leave, q / p);
  }
  return enter <= leave;
}

export function annotationTouches(annotation: Annotation, image: ImageSize, font: AnnotationFont | null, box: Bounds): boolean {
  const bounds = annotationBounds(annotation, image, font);
  const margin = 1;
  const meets = (b: Bounds) => b.left - margin < box.right && b.right + margin > box.left && b.top - margin < box.bottom && b.bottom + margin > box.top;
  if (!bounds || !meets(bounds)) return false;
  if (annotation.kind === "text") return true;
  if (annotation.kind === "rect") {
    const inset = (annotation.width * longSide(image)) / 2 + margin;
    const { a, b } = rectCorners(annotation, image);
    return !(box.left >= a.x + inset && box.right <= b.x - inset && box.top >= a.y + inset && box.bottom <= b.y - inset);
  }
  const g = arrowGeometry(annotation, image);
  const head = { left: Math.min(g.to.x, g.left.x, g.right.x), top: Math.min(g.to.y, g.left.y, g.right.y), right: Math.max(g.to.x, g.left.x, g.right.x), bottom: Math.max(g.to.y, g.left.y, g.right.y) };
  return meets(head) || segmentTouches(g.from, g.end, padBounds(box, g.width / 2 + margin));
}

export const hasText = (annotations: readonly Annotation[] | undefined) => !!annotations?.some((a) => a.kind === "text");

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function pathAttributes(path: AnnotationPath): Record<string, string> {
  return {
    d: path.d,
    fill: path.fill ?? "none",
    ...(path.stroke ? { stroke: path.stroke, "stroke-width": String(path.strokeWidth ?? 1) } : {}),
    ...(path.opacity !== undefined ? { opacity: String(path.opacity) } : {}),
    ...(path.join ? { "stroke-linejoin": path.join } : {}),
    ...(path.cap ? { "stroke-linecap": path.cap } : {}),
  };
}

export function annotationsSvg(paths: readonly AnnotationPath[], region: { left: number; top: number; width: number; height: number }): string {
  const body = paths
    .map((path) => `<path ${Object.entries(pathAttributes(path)).map(([key, value]) => `${key}="${escape(value)}"`).join(" ")}/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${region.width}" height="${region.height}" viewBox="${region.left} ${region.top} ${region.width} ${region.height}">${body}</svg>`;
}
