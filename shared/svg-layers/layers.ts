import { attrOf, elementChildren, type SvgElement, type SvgNode } from "./parse.ts";

// Слои SVG для редактора: видимые элементы верхнего уровня и применение правок (сдвиг, скрытие, текст).

export type SvgTextSlot = { key: string; text: string };
export type SvgLayer = { key: string; id: string | null; name: string; hidden: boolean; texts: SvgTextSlot[] };
export type LayerEdits = { moves: Record<string, { x: number; y: number }>; hidden: Record<string, boolean>; texts: Record<string, string> };
export const NO_EDITS: LayerEdits = { moves: {}, hidden: {}, texts: {} };

const NOT_DRAWN = new Set(["defs", "style", "title", "desc", "clipPath", "mask", "pattern", "marker", "linearGradient", "radialGradient", "filter", "symbol", "stop"]);
const isLayer = (el: SvgElement) => !NOT_DRAWN.has(el.name) && !el.name.startsWith("fe");

const NAMES: [RegExp, string][] = [
  [/(^|[-_ ])(bg|background|backdrop|sky|scenery)([-_ ]|$)/i, "Фон"],
  [/(text|title|caption|label|headline|heading|typography|lettering|slogan|tagline|words?)/i, "Надписи"],
  [/(character|hero|person|people|subject|figure|portrait|mascot|animal|creature)/i, "Персонаж"],
  [/logo|emblem|brand/i, "Логотип"],
  [/(decor|ornament|flourish|frame|border|sticker|icons?|stars?|sparkles?)/i, "Украшения"],
  [/(atmo|fx|effect|light|glow|fog|haze|mist|particle|dust|rain|snow|bokeh|overlay|vignette)/i, "Атмосфера"],
  [/foreground|fg/i, "Передний план"],
  [/shadow/i, "Тени"],
];

const isDigit = (c: number) => c >= 48 && c <= 57;
const isSpaceChar = (c: string) => /\s/.test(c);

function stripTrailingIndex(text: string): string {
  let i = text.length;
  while (i > 0 && isDigit(text.charCodeAt(i - 1))) i -= 1;
  if (i === text.length) return text;
  let j = i;
  while (j > 0 && isSpaceChar(text[j - 1]!)) j -= 1;
  return j < i ? text.slice(0, j) : text;
}

function stripCssImportant(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 9 || trimmed.slice(-9).toLowerCase() !== "important") return trimmed;
  let i = trimmed.length - 9;
  while (i > 0 && isSpaceChar(trimmed[i - 1]!)) i -= 1;
  return i > 0 && trimmed[i - 1] === "!" ? trimmed.slice(0, i - 1).trimEnd() : trimmed;
}

const declarationsOf = (style: string | undefined) =>
  (style ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.indexOf(":") > 0)
    .map((p) => {
      const colon = p.indexOf(":");
      return { property: p.slice(0, colon).trim().toLowerCase(), value: p.slice(colon + 1), text: p };
    });

function nameFromId(id: string): string {
  const named = NAMES.find(([pattern]) => pattern.test(id));
  if (named) return named[1];
  const words = stripTrailingIndex(id.replace(/^layer[-_ ]*/i, "").replace(/[-_]+/g, " ")).trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Слой";
}

const textOf = (el: SvgElement): string => el.children.map((node) => (node.type === "text" ? node.value : textOf(node))).join("");

function textSlots(el: SvgElement, key: string): SvgTextSlot[] {
  const children = elementChildren(el);
  if ((el.name === "text" || el.name === "tspan" || el.name === "textPath") && children.length === 0) return [{ key, text: textOf(el) }];
  return children.flatMap((child, index) => textSlots(child, key ? `${key}.${index}` : String(index)));
}

function nameFromLook(el: SvgElement): string {
  const text = textSlots(el, "")[0]?.text.trim();
  if (text) return `«${text.length > 24 ? `${text.slice(0, 23)}…` : text}»`;
  const hasImage = (node: SvgElement): boolean => node.name === "image" || node.name === "use" || elementChildren(node).some(hasImage);
  return hasImage(el) ? "Картинка" : el.name === "g" ? "Группа" : "Фигура";
}

const isHidden = (el: SvgElement) =>
  attrOf(el, "display")?.trim() === "none" ||
  attrOf(el, "visibility")?.trim() === "hidden" ||
  declarationsOf(attrOf(el, "style")).some(
    ({ property, value }) => property === "display" && stripCssImportant(value).toLowerCase() === "none",
  );

function container(root: SvgElement): { element: SvgElement; key: string } {
  let element = root;
  let key = "";
  for (;;) {
    const drawn = elementChildren(element).map((child, index) => ({ child, index })).filter(({ child }) => isLayer(child));
    const only = drawn.length === 1 ? drawn[0]! : null;
    if (!only || only.child.name !== "g" || elementChildren(only.child).filter(isLayer).length < 2) return { element, key };
    element = only.child;
    key = key ? `${key}.${only.index}` : String(only.index);
  }
}

export function findLayers(root: SvgElement): SvgLayer[] {
  const place = container(root);
  const layers = elementChildren(place.element)
    .map((el, i) => ({ el, key: place.key ? `${place.key}.${i}` : String(i) }))
    .filter(({ el }) => isLayer(el))
    .map(({ el, key }): SvgLayer => {
      const id = attrOf(el, "id") ?? null;
      return { key, id, name: id ? nameFromId(id) : nameFromLook(el), hidden: isHidden(el), texts: textSlots(el, key) };
    });
  const total = new Map<string, number>();
  for (const l of layers) total.set(l.name, (total.get(l.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return layers.map((l) => {
    if ((total.get(l.name) ?? 0) < 2) return l;
    const n = (seen.get(l.name) ?? 0) + 1;
    seen.set(l.name, n);
    return { ...l, name: `${l.name} ${n}` };
  });
}

export function elementAt(root: SvgElement, key: string): SvgElement | null {
  let el: SvgElement | undefined = root;
  for (const part of key.split(".")) {
    el = el ? elementChildren(el)[Number(part)] : undefined;
    if (!el) return null;
  }
  return el;
}

const round = (v: number) => Math.round(v * 100) / 100;
export const movedTransform = (own: string | undefined, move: { x: number; y: number }) =>
  `translate(${round(move.x)} ${round(move.y)})${own?.trim() ? ` ${own.trim()}` : ""}`;

const withAttr = (el: SvgElement, name: string, value: string | null): SvgElement => {
  const rest = el.attrs.filter(([k]) => k !== name);
  return { ...el, attrs: value === null ? rest : [...rest, [name, value]] };
};

function withStyle(el: SvgElement, drop: string[], add: string[]): SvgElement {
  const kept = declarationsOf(attrOf(el, "style")).filter(({ property }) => !drop.includes(property)).map(({ text }) => text);
  const style = [...kept, ...add].join(";");
  const index = el.attrs.findIndex(([k]) => k === "style");
  if (index < 0) return style ? { ...el, attrs: [...el.attrs, ["style", style]] } : el;
  return { ...el, attrs: el.attrs.flatMap((attr, i): [string, string][] => (i !== index ? [attr] : style ? [["style", style]] : [])) };
}

type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

export function transformMatrix(text: string): Matrix | null {
  const step = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)/y;
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  let pos = 0;
  const skipSpaces = () => {
    while (pos < text.length && isSpaceChar(text[pos]!)) pos += 1;
  };
  while (pos < text.length) {
    skipSpaces();
    if (pos >= text.length) break;
    if (text[pos] === ",") {
      pos += 1;
      skipSpaces();
    }
    step.lastIndex = pos;
    const found = step.exec(text);
    if (!found) return null;
    pos = step.lastIndex;
    const args = found[2]!.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (!args.every(Number.isFinite)) return null;
    const [a = 0, b, c] = args;
    const rad = (a * Math.PI) / 180;
    let next: Matrix;
    switch (`${found[1]}/${args.length}`) {
      case "matrix/6": next = args as Matrix; break;
      case "translate/1": case "translate/2": next = [1, 0, 0, 1, a, b ?? 0]; break;
      case "scale/1": case "scale/2": next = [a, 0, 0, b ?? a, 0, 0]; break;
      case "rotate/1": case "rotate/3": {
        const [cos, sin, cx, cy] = [Math.cos(rad), Math.sin(rad), b ?? 0, c ?? 0];
        next = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
        break;
      }
      case "skewX/1": next = [1, 0, Math.tan(rad), 1, 0, 0]; break;
      case "skewY/1": next = [1, Math.tan(rad), 0, 1, 0, 0]; break;
      default: return null;
    }
    matrix = multiply(matrix, next);
  }
  return matrix;
}

const cssNumber = (v: number) => String(Number(v.toFixed(6)) || 0);

function ownCssTransform(el: SvgElement): string {
  const fromStyle = declarationsOf(attrOf(el, "style")).find(({ property }) => property === "transform");
  if (fromStyle) return stripCssImportant(fromStyle.value);
  const own = attrOf(el, "transform");
  const m = own?.trim() ? transformMatrix(own) : null;
  if (!m || m.every((v, i) => v === [1, 0, 0, 1, 0, 0][i])) return "";
  return `matrix(${m.map(cssNumber).join(",")})`;
}

function withMove(el: SvgElement, move: { x: number; y: number }): SvgElement {
  const base = ownCssTransform(el);
  const css = `transform:translate(${round(move.x)}px,${round(move.y)}px)${base && base !== "none" ? ` ${base}` : ""} !important`;
  return withStyle(withAttr(el, "transform", movedTransform(attrOf(el, "transform"), move)), ["transform"], [css]);
}

function withVisibility(el: SvgElement, hidden: boolean): SvgElement {
  if (hidden) return withStyle(withAttr(el, "display", "none"), ["display"], ["display:none !important"]);
  return withStyle(withAttr(withAttr(el, "display", null), "visibility", null), ["display", "visibility"], ["display:inline !important", "visibility:visible !important"]);
}

export function meaningfulEdits(root: SvgElement, edits: LayerEdits): LayerEdits {
  const layers = findLayers(root);
  const texts = new Map(layers.flatMap((l) => l.texts.map((s) => [s.key, s.text] as const)));
  const hiddenNow = new Map(layers.map((l) => [l.key, l.hidden]));
  return {
    moves: Object.fromEntries(Object.entries(edits.moves).filter(([k, m]) => hiddenNow.has(k) && (round(m.x) !== 0 || round(m.y) !== 0))),
    hidden: Object.fromEntries(Object.entries(edits.hidden).filter(([k, h]) => hiddenNow.has(k) && hiddenNow.get(k) !== h)),
    texts: Object.fromEntries(Object.entries(edits.texts).filter(([k, t]) => texts.has(k) && texts.get(k) !== t)),
  };
}

export const isUnchanged = (root: SvgElement, edits: LayerEdits) => {
  const real = meaningfulEdits(root, edits);
  return Object.keys(real.moves).length + Object.keys(real.hidden).length + Object.keys(real.texts).length === 0;
};

export function applyLayerEdits(root: SvgElement, edits: LayerEdits): SvgElement {
  const real = meaningfulEdits(root, edits);
  const visit = (el: SvgElement, key: string): SvgElement => {
    let next = el;
    if (key in real.texts) next = { ...next, children: [{ type: "text", value: real.texts[key]! }] };
    else {
      let idx = -1;
      const children = el.children.map((node): SvgNode => (node.type === "text" ? node : visit(node, key ? `${key}.${++idx}` : String(++idx))));
      if (children.some((c, i) => c !== el.children[i])) next = { ...next, children };
    }
    if (real.moves[key]) next = withMove(next, real.moves[key]!);
    if (key in real.hidden) next = withVisibility(next, real.hidden[key]!);
    return next;
  };
  return visit(root, "");
}
