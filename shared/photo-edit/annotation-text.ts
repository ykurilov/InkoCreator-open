// Раскладка подписей пометок: текст → один контур из глифов встроенного шрифта.

export type AnnotationFont = {
  unitsPerEm: number;
  ascender: number;
  descender: number;
  glyphs: Record<string, [number, string]>;
  kerning: Record<string, number>;
};

export const LINE_HEIGHT = 1.25;
export type LaidGlyph = { d: string; left: number; top: number; right: number; bottom: number };
export type TextLayout = { d: string; width: number; height: number; glyphs: LaidGlyph[] };

type Segment = [command: string, ...numbers: number[]];
const parsed = new WeakMap<AnnotationFont, Map<string, Segment[]>>();

function segmentsOf(font: AnnotationFont, char: string): Segment[] {
  let cache = parsed.get(font);
  if (!cache) parsed.set(font, (cache = new Map()));
  let segments = cache.get(char);
  if (!segments) {
    segments = [...(font.glyphs[char]?.[1] ?? "").matchAll(/([MLQCZ])([^MLQCZ]*)/g)].map((m) => [
      m[1]!,
      ...(m[2]!.trim() ? m[2]!.trim().split(/[\s,]+/).map(Number) : []),
    ]);
    cache.set(char, segments);
  }
  return segments;
}

const num = (v: number) => String(Math.round(v * 100) / 100);
const glyphChar = (font: AnnotationFont, char: string) => (char === "\t" ? " " : font.glyphs[char] ? char : null);
const graphemes = new Intl.Segmenter("ru", { granularity: "grapheme" });
const isMark = (char: string) => /^\p{Mn}$/u.test(char) && !/[\uFE00-\uFE0F]/.test(char);

export function keepDrawable(text: string, font: AnnotationFont): { text: string; dropped: string[] } {
  let kept = "";
  const dropped: string[] = [];
  for (const { segment } of graphemes.segment(text.normalize("NFC"))) {
    if (segment === "\n" || segment === "\t" || segment === "\r\n" || font.glyphs[segment]) {
      kept += segment;
      continue;
    }
    const [base = "", ...marks] = [...segment];
    const accented = !!font.glyphs[base] && marks.length > 0 && marks.every(isMark);
    kept += accented ? base + marks.filter((m) => font.glyphs[m]).join("") : "";
    const gone = accented ? marks.filter((m) => !font.glyphs[m]).map((m) => `\u25CC${m}`) : [segment];
    for (const item of gone) if (!dropped.includes(item)) dropped.push(item);
  }
  return { text: kept, dropped };
}

const MARK_GAP = 0.03;

function outlineBox(font: AnnotationFont, char: string) {
  const box = { left: Infinity, right: -Infinity, bottom: -Infinity };
  for (const [, ...numbers] of segmentsOf(font, char))
    for (let i = 0; i < numbers.length; i += 2) {
      box.left = Math.min(box.left, numbers[i]!);
      box.right = Math.max(box.right, numbers[i]!);
      box.bottom = Math.max(box.bottom, numbers[i + 1]!);
    }
  return box;
}

export function layoutText(text: string, size: number, font: AnnotationFont, origin = { x: 0, y: 0 }): TextLayout {
  const scale = size / font.unitsPerEm;
  const step = size * LINE_HEIGHT;
  const ascent = font.ascender * scale;
  const lines = text.split("\n");
  const glyphs: LaidGlyph[] = [];
  let width = 0;
  lines.forEach((line, row) => {
    const baseline = origin.y + ascent + row * step;
    let pen = 0;
    let previous = "";
    let letter: LaidGlyph | null = null;
    for (const raw of line) {
      const char = glyphChar(font, raw);
      if (!char) continue;
      const mark = isMark(char) && letter !== null;
      if (previous && !mark) pen += (font.kerning[previous + char] ?? 0) * scale;
      let sx = 0;
      let sy = 0;
      if (mark) {
        const own = outlineBox(font, char);
        sx = (letter!.left + letter!.right) / 2 - origin.x - pen - ((own.left + own.right) / 2) * scale;
        sy = Math.min(0, letter!.top - MARK_GAP * size - (baseline + own.bottom * scale));
      }
      let d = "";
      const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
      for (const [command, ...numbers] of segmentsOf(font, char)) {
        d += command;
        for (let i = 0; i < numbers.length; i += 2) {
          const x = origin.x + pen + sx + numbers[i]! * scale;
          const y = baseline + sy + numbers[i + 1]! * scale;
          d += `${i ? " " : ""}${num(x)} ${num(y)}`;
          box.left = Math.min(box.left, x);
          box.right = Math.max(box.right, x);
          box.top = Math.min(box.top, y);
          box.bottom = Math.max(box.bottom, y);
        }
      }
      if (d) glyphs.push({ d, ...box });
      if (mark) continue;
      letter = d ? { d, ...box } : null;
      pen += font.glyphs[char]![0] * scale;
      previous = char;
    }
    width = Math.max(width, pen);
  });
  return { d: glyphs.map((g) => g.d).join(""), width, height: (lines.length - 1) * step + (font.ascender - font.descender) * scale, glyphs };
}
