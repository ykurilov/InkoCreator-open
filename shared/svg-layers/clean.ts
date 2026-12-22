import { parseSvg, serializeSvg, SvgTooComplex, type SvgElement, type SvgNode } from "./parse.ts";

// Вычистка SVG по разрешённому списку: скрипты, on*, анимации, foreignObject и внешние ссылки отбрасываются.

export const SVG_LAYERS_MAX_BYTES = 20 * 1024 * 1024;
export type CleanSvg = { ok: true; svg: string; root: SvgElement } | { ok: false; reason: "not_svg" | "too_large" | "too_complex" };

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
export const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

const words = (text: string) => new Set(text.trim().split(/\s+/));

const ELEMENTS = words(`
  svg g defs symbol use switch title desc style path rect circle ellipse line polyline polygon text tspan textPath image
  clipPath mask pattern marker linearGradient radialGradient stop filter
  feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap
  feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode
  feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence
`);

const RENAMED: Record<string, string> = { a: "g" };

const ATTRIBUTES = words(`
  id class style transform lang xml:space xml:lang tabindex systemLanguage
  x y x1 y1 x2 y2 cx cy r rx ry fx fy fr width height d points pathLength viewBox preserveAspectRatio version baseProfile
  dx dy rotate textLength lengthAdjust startOffset method spacing side href xlink:href xlink:title
  gradientUnits gradientTransform spreadMethod offset patternUnits patternContentUnits patternTransform
  clipPathUnits maskUnits maskContentUnits filterUnits primitiveUnits markerUnits markerWidth markerHeight refX refY orient crossorigin
  in in2 result stdDeviation edgeMode mode operator k1 k2 k3 k4 values type tableValues slope intercept amplitude exponent scale
  xChannelSelector yChannelSelector radius baseFrequency numOctaves seed stitchTiles order kernelMatrix divisor bias targetX targetY
  preserveAlpha kernelUnitLength surfaceScale diffuseConstant specularConstant specularExponent azimuth elevation z pointsAtX pointsAtY pointsAtZ limitingConeAngle
  fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset
  opacity color display visibility overflow clip clip-path clip-rule mask filter marker-start marker-mid marker-end paint-order vector-effect pointer-events
  stop-color stop-opacity flood-color flood-opacity lighting-color color-interpolation color-interpolation-filters shape-rendering image-rendering text-rendering
  mix-blend-mode isolation font-family font-size font-size-adjust font-stretch font-style font-variant font-weight font
  text-anchor text-decoration dominant-baseline alignment-baseline baseline-shift letter-spacing word-spacing writing-mode direction unicode-bidi white-space
  transform-origin transform-box
`);

const IMAGE_HREF = new Set(["image", "feImage"]);
const LOCAL_REF = /^#[^\s#]+$/;
const DATA_IMAGE = /^data:image\/(png|jpe?g|webp|gif|avif|bmp|svg\+xml)[;,]/i;
const STYLESHEET_MAX_CHARS = 256 * 1024;
const STYLE_ATTR_MAX_CHARS = 64 * 1024;
const RISKY_CSS = /@import|@namespace|(^|[^\w])(image-set|image|cross-fade|element|paint|src|expression)\s*\(|behavior|-moz-binding|javascript:|vbscript:/i;
const SAFE_SELECTOR = /^[^@<>{}]+$/;
const SHADOW_SELECTOR = /:(host|part|slotted)/i;
const UNWRAPPED_AT_RULES = new Set(["media", "supports"]);
const TEXT_PARENTS = new Set(["text", "tspan", "textPath", "style", "title", "desc"]);
const HEAVY_LIMITS: Record<string, Record<string, number>> = {
  feMorphology: { radius: 32 },
  feTurbulence: { numOctaves: 8 },
  feConvolveMatrix: { order: 5 },
};
const MAX_DRAWN = 200_000;
const MAX_USE_DEPTH = 16;

const compact = (value: string) => value.replace(/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\ufeff]+/g, "").toLowerCase();
const isCssSpace = (c: string | undefined) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

const safeHref = (element: string, value: string): boolean => {
  const trimmed = value.trim();
  return LOCAL_REF.test(trimmed) || (IMAGE_HREF.has(element) && DATA_IMAGE.test(trimmed));
};

function stripComments(css: string): string {
  if (!css.includes("/*")) return css;
  const parts: string[] = [];
  for (let i = 0; ; ) {
    const start = css.indexOf("/*", i);
    if (start < 0) return parts.concat(css.slice(i)).join("");
    parts.push(css.slice(i, start));
    const end = css.indexOf("*/", start + 2);
    if (end < 0) return parts.join("");
    i = end + 2;
  }
}

function onlyLocalUrls(value: string): boolean {
  const lower = value.toLowerCase();
  for (let i = 0; ; ) {
    const at = lower.indexOf("url", i);
    if (at < 0) return true;
    let j = at + 3;
    while (isCssSpace(value[j])) j += 1;
    if (value[j] !== "(") {
      i = at + 3;
      continue;
    }
    const close = value.indexOf(")", j + 1);
    if (close < 0) return false;
    let target = value.slice(j + 1, close).trim();
    const quote = target[0];
    if (quote === '"' || quote === "'") {
      if (target.length < 2 || target.at(-1) !== quote) return false;
      target = target.slice(1, -1).trim();
    }
    if (!LOCAL_REF.test(target)) return false;
    i = close + 1;
  }
}

const safeCssValue = (value: string) => !value.includes("\\") && !RISKY_CSS.test(value) && onlyLocalUrls(value);

function cleanDeclarations(text: string): string {
  return text
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const colon = part.indexOf(":");
      return colon > 0 && ATTRIBUTES.has(part.slice(0, colon).trim().toLowerCase()) && safeCssValue(part.slice(colon + 1));
    })
    .join(";");
}

export const cleanStyleAttr = (style: string): string =>
  style.length > STYLE_ATTR_MAX_CHARS || style.includes("\\") ? "" : cleanDeclarations(stripComments(style));

function nextOf(text: string, from: number, stops: string): number {
  for (let i = from; i < text.length; i += 1) if (stops.includes(text[i]!)) return i;
  return -1;
}

function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

function cleanStylesheet(css: string): string {
  if (css.length > STYLESHEET_MAX_CHARS || css.includes("\\")) return "";
  const text = stripComments(css);
  const rules: string[] = [];
  for (let i = 0; i < text.length; ) {
    while (isCssSpace(text[i])) i += 1;
    if (i >= text.length) break;
    if (text[i] === "}") { i += 1; continue; }
    if (text[i] === "@") {
      const stop = nextOf(text, i, ";{}");
      if (stop < 0) break;
      const name = /^@([-\w]*)/.exec(text.slice(i, Math.min(stop, i + 64)))?.[1]?.toLowerCase() ?? "";
      if (text[stop] !== "{" || UNWRAPPED_AT_RULES.has(name)) { i = stop + 1; continue; }
      const end = blockEnd(text, stop);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const open = nextOf(text, i, "{}");
    if (open < 0) break;
    if (text[open] === "}") { i = open + 1; continue; }
    const close = nextOf(text, open + 1, "{}");
    if (close < 0) break;
    if (text[close] === "{") {
      const end = blockEnd(text, open);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const selector = text.slice(i, open).trim().replace(/\s+/g, " ");
    if (SAFE_SELECTOR.test(selector) && !SHADOW_SELECTOR.test(selector)) {
      const declarations = cleanDeclarations(text.slice(open + 1, close));
      if (declarations) rules.push(`${selector}{${declarations}}`);
    }
    i = close + 1;
  }
  return rules.join("");
}

function withinHeavyLimit(element: string, name: string, value: string): boolean {
  const max = HEAVY_LIMITS[element]?.[name];
  if (max === undefined) return true;
  return value.trim().split(/[\s,]+/).every((part) => {
    const n = Number(part);
    return Number.isFinite(n) && Math.abs(n) <= max;
  });
}

function drawnCount(root: SvgElement): number {
  const byId = new Map<string, SvgElement>();
  const collect = (el: SvgElement) => {
    const id = el.attrs.find(([n]) => n === "id")?.[1];
    if (id !== undefined && !byId.has(id)) byId.set(id, el);
    for (const child of el.children) if (child.type === "element") collect(child);
  };
  collect(root);
  const memo = new Map<SvgElement, number>();
  const active = new Set<SvgElement>();
  const count = (el: SvgElement, depth: number): number => {
    const known = memo.get(el);
    if (known !== undefined) return known;
    if (active.has(el)) return 0;
    active.add(el);
    let total = 1;
    for (const child of el.children) if (child.type === "element" && total <= MAX_DRAWN) total += count(child, depth);
    if (el.name === "use" && total <= MAX_DRAWN) {
      const href = el.attrs.find(([n]) => n === "href" || n === "xlink:href")?.[1]?.trim();
      const target = href?.startsWith("#") ? byId.get(href.slice(1)) : undefined;
      if (target) {
        if (depth >= MAX_USE_DEPTH) throw new SvgTooComplex();
        total += count(target, depth + 1);
      }
    }
    active.delete(el);
    const capped = Math.min(total, MAX_DRAWN + 1);
    memo.set(el, capped);
    return capped;
  };
  return count(root, 0);
}

export function attrVerdict(element: string, name: string, value: string): string | null {
  if (!ATTRIBUTES.has(name) || value.includes("\\")) return null;
  const plain = compact(value);
  if (plain.includes("javascript:") || plain.includes("vbscript:") || plain.includes("data:text")) return null;
  if (name === "href" || name === "xlink:href") return safeHref(element, value) ? value.trim() : null;
  if (name === "style") return cleanStyleAttr(value) || null;
  return safeCssValue(value) && withinHeavyLimit(element, name, value) ? value : null;
}

export function embeddedImages(root: SvgElement): Set<string> {
  const found = new Set<string>();
  const visit = (el: SvgElement) => {
    for (const [name, value] of el.attrs) {
      if ((name === "href" || name === "xlink:href") && value.trim().toLowerCase().startsWith("data:")) found.add(value.trim());
    }
    for (const child of el.children) if (child.type === "element") visit(child);
  };
  visit(root);
  return found;
}

export const isAllowedElement = (name: string) => ELEMENTS.has(name);
export const stylesheetVerdict = (css: string) => cleanStylesheet(css);

function cleanAttrs(element: string, attrs: [string, string][], root: boolean): [string, string][] {
  const kept: [string, string][] = root ? [["xmlns", SVG_NAMESPACE], ["xmlns:xlink", XLINK_NAMESPACE]] : [];
  for (const [name, value] of attrs) {
    const verdict = attrVerdict(element, name, value);
    if (verdict !== null) kept.push([name, verdict]);
  }
  return kept;
}

function cleanNode(node: SvgNode, parent: string): SvgNode | null {
  if (node.type === "text") {
    if (!TEXT_PARENTS.has(parent)) return null;
    if (parent !== "style") return node;
    const css = cleanStylesheet(node.value);
    return css ? { type: "text", value: css } : null;
  }
  const name = RENAMED[node.name] ?? node.name;
  if (!ELEMENTS.has(name)) return null;
  const children = node.children.map((child) => cleanNode(child, name)).filter((c): c is SvgNode => c !== null);
  if (name === "style" && children.length === 0) return null;
  return { type: "element", name, attrs: node.name in RENAMED ? [] : cleanAttrs(name, node.attrs, false), children };
}

export function cleanSvg(text: string): CleanSvg {
  if (text.length > SVG_LAYERS_MAX_BYTES) return { ok: false, reason: "too_large" };
  try {
    const parsed = parseSvg(text);
    if (!parsed || parsed.name !== "svg") return { ok: false, reason: "not_svg" };
    const children = parsed.children.map((child) => cleanNode(child, "svg")).filter((c): c is SvgNode => c !== null);
    const root: SvgElement = { type: "element", name: "svg", attrs: cleanAttrs("svg", parsed.attrs, true), children };
    if (drawnCount(root) > MAX_DRAWN) return { ok: false, reason: "too_complex" };
    const svg = serializeSvg(root);
    return svg.length > SVG_LAYERS_MAX_BYTES ? { ok: false, reason: "too_large" } : { ok: true, svg, root };
  } catch (error) {
    if (error instanceof SvgTooComplex) return { ok: false, reason: "too_complex" };
    throw error;
  }
}
