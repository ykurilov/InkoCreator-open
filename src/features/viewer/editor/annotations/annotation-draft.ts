import type { CropFrame } from "@shared/crop";
import { keepDrawable, type AnnotationFont } from "@shared/photo-edit/annotation-text";
import {
  annotationBounds, LINE_STEPS, LINE_WIDTH, MAX_TEXT_LENGTH, MAX_TEXT_LINES, TEXT_SIZE, TEXT_STEPS,
  textLines, visibleMinimum, type Annotation, type AnnotationColor, type AnnotationPoint, type ImageSize,
} from "@shared/photo-edit/annotations";
import type { EditRecipe } from "@shared/photo-edit/recipe";

export type NoteTool = Annotation["kind"];
export type LineStep = (typeof LINE_STEPS)[number]["id"];
export type TextStep = (typeof TEXT_STEPS)[number]["id"];
export type NoteStyle = { color: AnnotationColor; line: LineStep; text: TextStep };
export const DEFAULT_NOTE_STYLE: NoteStyle = { color: "red", line: "medium", text: "medium" };
export type NoteHandle = "from" | "to" | "tl" | "tr" | "bl" | "br";
export const HISTORY_LIMIT = 50;
export const MIN_GESTURE_PX = 6;
export type TextSession = { id: string; base: Annotation[] };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const share = (value: number) => Math.round(clamp(value, 0, 1) * 10000) / 10000;
const pointOf = (point: AnnotationPoint): AnnotationPoint => ({ x: share(point.x), y: share(point.y) });
const longSide = (size: { width: number; height: number }) => Math.max(size.width, size.height);
const fromFrame = (stepShare: number, frame: CropFrame, image: ImageSize) => (stepShare * longSide(frame)) / longSide(image);

export const notesOf = (recipe: EditRecipe): Annotation[] => recipe.annotations ?? [];

export function withNotes(recipe: EditRecipe, list: Annotation[]): EditRecipe {
  const { annotations: _old, ...rest } = recipe;
  return list.length ? { ...rest, annotations: list } : rest;
}

export function lineWidthFor(step: LineStep, frame: CropFrame, image: ImageSize): number {
  const value = Math.max(fromFrame(LINE_STEPS.find((s) => s.id === step)!.share, frame, image), visibleMinimum(image).width);
  return Math.round(clamp(value, LINE_WIDTH.min, LINE_WIDTH.max) * 100000) / 100000;
}

export function textSizeFor(step: TextStep, frame: CropFrame, image: ImageSize): number {
  const value = Math.max(fromFrame(TEXT_STEPS.find((s) => s.id === step)!.share, frame, image), visibleMinimum(image).size);
  return Math.round(clamp(value, TEXT_SIZE.min, TEXT_SIZE.max) * 100000) / 100000;
}

export function nearestStep(note: Annotation, frame: CropFrame, image: ImageSize): LineStep | TextStep {
  const closest = <T extends string>(ids: readonly T[], valueOf: (id: T) => number, value: number) =>
    ids.reduce((best, id) => (Math.abs(valueOf(id) - value) < Math.abs(valueOf(best) - value) ? id : best));
  return note.kind === "text"
    ? closest(TEXT_STEPS.map((s) => s.id), (id) => textSizeFor(id, frame, image), note.size)
    : closest(LINE_STEPS.map((s) => s.id), (id) => lineWidthFor(id, frame, image), note.width);
}

export function newNoteId(list: readonly Annotation[]): string {
  const taken = new Set(list.map((note) => note.id));
  let n = list.length + 1;
  while (taken.has(`note-${n}`)) n += 1;
  return `note-${n}`;
}

export function createNote(tool: NoteTool, from: AnnotationPoint, to: AnnotationPoint, style: NoteStyle, frame: CropFrame, image: ImageSize, list: readonly Annotation[]): Annotation {
  const id = newNoteId(list);
  return tool === "text"
    ? { id, kind: "text", at: pointOf(from), text: "", color: style.color, size: textSizeFor(style.text, frame, image) }
    : { id, kind: tool, from: pointOf(from), to: pointOf(to), color: style.color, width: lineWidthFor(style.line, frame, image) };
}

export function degenerate(note: Annotation): boolean {
  if (note.kind === "arrow") return note.from.x === note.to.x && note.from.y === note.to.y;
  return note.kind === "rect" && (note.from.x === note.to.x || note.from.y === note.to.y);
}

export const tooSmall = (from: AnnotationPoint, to: AnnotationPoint, image: ImageSize, perScreenPx: number) =>
  Math.hypot((to.x - from.x) * image.width, (to.y - from.y) * image.height) < MIN_GESTURE_PX * perScreenPx;

export function moveNote(note: Annotation, dx: number, dy: number): Annotation {
  const points = note.kind === "text" ? [note.at] : [note.from, note.to];
  const sx = clamp(dx, -Math.min(...points.map((p) => p.x)), 1 - Math.max(...points.map((p) => p.x)));
  const sy = clamp(dy, -Math.min(...points.map((p) => p.y)), 1 - Math.max(...points.map((p) => p.y)));
  const shift = (p: AnnotationPoint) => pointOf({ x: p.x + sx, y: p.y + sy });
  return note.kind === "text" ? { ...note, at: shift(note.at) } : { ...note, from: shift(note.from), to: shift(note.to) };
}

const rectSides = (note: Extract<Annotation, { kind: "rect" }>) => ({
  left: Math.min(note.from.x, note.to.x),
  right: Math.max(note.from.x, note.to.x),
  top: Math.min(note.from.y, note.to.y),
  bottom: Math.max(note.from.y, note.to.y),
});

export function handlesOf(note: Annotation): { id: NoteHandle; point: AnnotationPoint }[] {
  if (note.kind === "arrow") return [{ id: "from", point: note.from }, { id: "to", point: note.to }];
  if (note.kind === "text") return [];
  const s = rectSides(note);
  return [
    { id: "tl", point: { x: s.left, y: s.top } },
    { id: "tr", point: { x: s.right, y: s.top } },
    { id: "bl", point: { x: s.left, y: s.bottom } },
    { id: "br", point: { x: s.right, y: s.bottom } },
  ];
}

export function dragHandle(note: Annotation, handle: NoteHandle, point: AnnotationPoint): Annotation {
  const p = pointOf(point);
  if (note.kind === "arrow") return handle === "from" ? { ...note, from: p } : handle === "to" ? { ...note, to: p } : note;
  if (note.kind !== "rect") return note;
  const s = rectSides(note);
  if (handle === "tl" || handle === "bl") s.left = p.x;
  if (handle === "tr" || handle === "br") s.right = p.x;
  if (handle === "tl" || handle === "tr") s.top = p.y;
  if (handle === "bl" || handle === "br") s.bottom = p.y;
  return { ...note, from: { x: s.left, y: s.top }, to: { x: s.right, y: s.bottom } };
}

export function restyle(note: Annotation, change: { color?: AnnotationColor; width?: number; size?: number }): Annotation {
  const color = change.color ?? note.color;
  return note.kind === "text" ? { ...note, color, size: change.size ?? note.size } : { ...note, color, width: change.width ?? note.width };
}

function segmentDistance(p: AnnotationPoint, a: AnnotationPoint, b: AnnotationPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length, 0, 1) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function hitNote(list: readonly Annotation[], point: AnnotationPoint, image: ImageSize, font: AnnotationFont | null, tolerance: number): string | null {
  const long = longSide(image);
  const px = (p: AnnotationPoint) => ({ x: p.x * image.width, y: p.y * image.height });
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const note = list[i]!;
    if (note.kind === "arrow") {
      if (segmentDistance(point, px(note.from), px(note.to)) <= (note.width * long) / 2 + tolerance) return note.id;
    } else if (note.kind === "rect") {
      const s = rectSides(note);
      const [a, b] = [px({ x: s.left, y: s.top }), px({ x: s.right, y: s.bottom })];
      const reach = (note.width * long) / 2 + tolerance;
      const corners = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
      if (corners.some((c, k) => segmentDistance(point, c, corners[(k + 1) % 4]!) <= reach)) return note.id;
    } else {
      const bounds = annotationBounds(note, image, font);
      if (bounds && point.x >= bounds.left - tolerance && point.x <= bounds.right + tolerance && point.y >= bounds.top - tolerance && point.y <= bounds.bottom + tolerance) return note.id;
    }
  }
  return null;
}

export function pushHistory(past: readonly Annotation[][], list: Annotation[]): Annotation[][] {
  const next = [...past, list];
  return next.length > HISTORY_LIMIT ? next.slice(next.length - HISTORY_LIMIT) : next;
}

const sameList = (a: readonly Annotation[], b: readonly Annotation[]) => a === b || JSON.stringify(a) === JSON.stringify(b);
const blankText = (note: Annotation | undefined) => note?.kind === "text" && !note.text.trim();

export function endTextInput(list: Annotation[], base: Annotation[] | null, id: string): { list: Annotation[]; step: Annotation[] | null } {
  const next = blankText(list.find((note) => note.id === id)) ? list.filter((note) => note.id !== id) : list;
  return { list: next, step: base && !sameList(base, next) ? base : null };
}

export function removeNote(list: Annotation[], id: string, base: Annotation[] | null): { list: Annotation[]; steps: Annotation[][] } {
  const next = list.filter((note) => note.id !== id);
  const chain = [...(base ? [base] : []), ...(blankText(list.find((note) => note.id === id)) ? [] : [list])];
  return { list: next, steps: chain.filter((state, i) => !sameList(state, chain[i + 1] ?? next)) };
}

export function textStep(list: Annotation[], session: TextSession): Annotation[] | null {
  return blankText(list.find((note) => note.id === session.id)) || sameList(session.base, list) ? null : session.base;
}

export function restyleInInput(list: Annotation[], session: TextSession, next: Annotation[]): { steps: Annotation[][]; base: Annotation[] } {
  if (blankText(list.find((note) => note.id === session.id))) return { steps: [], base: session.base };
  const typed = textStep(list, session);
  return { steps: [...(typed ? [typed] : []), list], base: next };
}

export const canUndoNotes = (list: Annotation[], past: readonly Annotation[][], session: TextSession | null) =>
  past.length > 0 || (session !== null && !sameList(session.base, list));

export function undoNotes(list: Annotation[], past: Annotation[][], session: TextSession | null): { list: Annotation[]; past: Annotation[][] } {
  if (session) {
    const done = endTextInput(list, session.base, session.id);
    if (done.step) return { list: done.step, past };
    if (done.list !== list) return { list: done.list, past };
  }
  const previous = past[past.length - 1];
  return previous ? { list: previous, past: past.slice(0, -1) } : { list, past };
}

export function typedText(value: string, font: AnnotationFont): { text: string; dropped: string[]; clipped: boolean } {
  const drawable = keepDrawable(value.replace(/\r\n?/g, "\n").replace(/\t/g, " "), font);
  const lines = textLines(drawable.text);
  return { text: lines.slice(0, MAX_TEXT_LINES).join("\n").slice(0, MAX_TEXT_LENGTH), dropped: drawable.dropped, clipped: lines.length > MAX_TEXT_LINES };
}
