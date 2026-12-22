import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

/** Нужное из opentype.js (у пакета нет типов). */
type Command = { type: "M" | "L" | "Q" | "C" | "Z"; x: number; y: number; x1: number; y1: number; x2: number; y2: number };
type Glyph = { advanceWidth?: number; getPath: (x: number, y: number, size: number) => { commands: Command[] } };
type Font = {
  unitsPerEm: number;
  ascender: number;
  descender: number;
  tables: { cmap: { glyphIndexMap: Record<string, number> } };
  glyphs: { get: (index: number) => Glyph };
  getKerningValue: (left: Glyph, right: Glyph) => number;
};
const { parse } = createRequire(import.meta.url)("opentype.js") as { parse: (buffer: ArrayBuffer) => Font };

// Контуры шрифта подписей: из TTF — в модуль, которым пользуются и экран, и сервер.
// Так текст на экране и в файле одной ширины и формы на любом сервере и в любом браузере: системные шрифты не нужны.
// Запуск: pnpm tsx scripts/build-annotation-font.ts (после смены шрифта в tools/fonts).

const SOURCE = new URL("../tools/fonts/GolosText-SemiBold.ttf", import.meta.url);
const TARGET = new URL("../shared/photo-edit/annotation-font.ts", import.meta.url);

const data = readFileSync(SOURCE);
const font = parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);

/** Контур глифа: команды подряд, ось y — вниз (как на экране), целые единицы шрифта. */
function outline(glyph: Glyph): string {
  const parts: string[] = [];
  for (const command of glyph.getPath(0, 0, font.unitsPerEm).commands) {
    const n = (value: number) => Math.round(value);
    if (command.type === "M" || command.type === "L") parts.push(`${command.type}${n(command.x)} ${n(command.y)}`);
    else if (command.type === "Q") parts.push(`Q${n(command.x1)} ${n(command.y1)} ${n(command.x)} ${n(command.y)}`);
    else if (command.type === "C") parts.push(`C${n(command.x1)} ${n(command.y1)} ${n(command.x2)} ${n(command.y2)} ${n(command.x)} ${n(command.y)}`);
    else if (command.type === "Z") parts.push("Z");
  }
  return parts.join("");
}

const chars: string[] = [];
const glyphs: Record<string, [number, string]> = {};
const byChar = new Map<string, Glyph>();
for (const [code, index] of Object.entries(font.tables.cmap.glyphIndexMap)) {
  const char = String.fromCodePoint(Number(code));
  if (/\p{Cc}/u.test(char)) continue;
  const glyph = font.glyphs.get(index);
  chars.push(char);
  byChar.set(char, glyph);
  glyphs[char] = [Math.round(glyph.advanceWidth ?? 0), outline(glyph)];
}

// Знаков, которые просят в пометках, в Golos Text нет: стрелки вбок и по диагонали — повёрнутая «↑» шрифта,
// галочки и крестики — ломаные той же толщины, что штрихи букв. Без них такие знаки стали бы «?».
type Point = [number, number];
const pointsOf = (path: string): Point[] => [...path.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)].map((m) => [Number(m[1]), Number(m[2])]);
function rotated(source: string, degrees: number): [number, string] {
  const [advance, path] = glyphs[source]!;
  const points = pointsOf(path);
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const bearing = Math.min(...xs);
  const angle = (degrees * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const turn = (x: number, y: number): Point => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
  const turnedXs = points.map(([x, y]) => turn(x, y)[0]);
  const width = Math.max(...turnedXs) - Math.min(...turnedXs);
  const next = Math.max(advance, Math.round(width + bearing * 2));
  const shift = next / 2 - cx;
  const out = path.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => {
    const [tx, ty] = turn(Number(x), Number(y));
    return `${Math.round(tx + shift)} ${Math.round(ty)}`;
  });
  return [next, out];
}
/** Ломаная толщины width → многоугольник (стык — острый угол, концы — срез). */
function stroke(line: Point[], width: number): string {
  const half = width / 2;
  const normal = (a: Point, b: Point): Point => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return [(-(b[1] - a[1]) / length) * half, ((b[0] - a[0]) / length) * half];
  };
  const side = (sign: 1 | -1): Point[] =>
    line.map((point, i) => {
      const before = i > 0 ? normal(line[i - 1]!, point) : null;
      const after = i < line.length - 1 ? normal(point, line[i + 1]!) : null;
      if (!before || !after) {
        const n = (before ?? after)!;
        return [point[0] + n[0] * sign, point[1] + n[1] * sign];
      }
      // Острый стык: смещение по биссектрисе, чтобы обе стороны остались толщины width.
      const mx = before[0] + after[0];
      const my = before[1] + after[1];
      const scale = (half * half) / (mx * before[0] + my * before[1]);
      return [point[0] + mx * scale * sign, point[1] + my * scale * sign];
    });
  const ring = [...side(1), ...side(-1).reverse()];
  // Обход по часовой стрелке у всех частей: пересечения крестика закрашиваются целиком.
  const area = ring.reduce((sum, [x, y], i) => sum + x * ring[(i + 1) % ring.length]![1] - ring[(i + 1) % ring.length]![0] * y, 0);
  const ordered = area < 0 ? ring.reverse() : ring;
  return ordered.map(([x, y], i) => `${i ? "L" : "M"}${Math.round(x)} ${Math.round(y)}`).join("") + "Z";
}
const ARROWS: [string, number][] = [["→", 90], ["←", -90], ["↗", 45], ["↘", 135], ["↙", -135], ["↖", -45]];
for (const [char, degrees] of ARROWS) if (!glyphs[char]) glyphs[char] = rotated("↑", degrees);
const MARKS: [string, number, Point[][]][] = [
  ["✓", 95, [[[95, -330], [255, -150], [585, -600]]]],
  ["✔", 140, [[[95, -330], [255, -150], [585, -600]]]],
  ["✗", 95, [[[130, -600], [560, -70]], [[560, -600], [130, -70]]]],
  ["✘", 140, [[[130, -600], [560, -70]], [[560, -600], [130, -70]]]],
];
for (const [char, width, lines] of MARKS) if (!glyphs[char]) glyphs[char] = [690, lines.map((line) => stroke(line, width)).join("")];
// «₽» (цены в подписях): «Р» шрифта, сдвинутая вправо, с перекладиной поперёк ножки под чашей — чуть тоньше штрихов «Р»,
// чтобы знак не расплывался.
if (!glyphs["₽"]) {
  const [advance, path] = glyphs["Р"]!;
  const shift = 50;
  const letter = path.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => `${Math.round(Number(x) + shift)} ${y}`);
  glyphs["₽"] = [advance + shift, letter + stroke([[20, -155], [470, -155]], 100)];
}

const kerning: Record<string, number> = {};
for (const left of chars)
  for (const right of chars) {
    const value = Math.round(font.getKerningValue(byChar.get(left)!, byChar.get(right)!));
    if (value) kerning[left + right] = value;
  }

const metrics = { unitsPerEm: font.unitsPerEm, ascender: font.ascender, descender: font.descender };
const body = `// Создано scripts/build-annotation-font.ts из tools/fonts/GolosText-SemiBold.ttf (лицензия OFL, tools/fonts/OFL.txt). Не править руками.
// Контуры глифов подписей: [ширина, контур в единицах шрифта, ось y вниз от базовой линии].

import type { AnnotationFont } from "./annotation-text.ts";

export const ANNOTATION_FONT: AnnotationFont = {
  ...${JSON.stringify(metrics)},
  glyphs: ${JSON.stringify(glyphs)},
  kerning: ${JSON.stringify(kerning)},
};
`;
writeFileSync(TARGET, body);
console.log(`Глифов: ${chars.length}, пар кернинга: ${Object.keys(kerning).length}, ${Math.round(body.length / 1024)} КБ`);
