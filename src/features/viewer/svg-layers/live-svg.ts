import { applyLayerEdits, attrOf, elementAt, type LayerEdits, type SvgElement, type SvgLayer } from "@shared/svg-layers";
import { framedRoot } from "./frame";

const SHADOW_STYLE = ":host{display:block;width:100%;height:100%;overflow:hidden;contain:strict}";
const SYNCED = ["transform", "display", "visibility", "style"] as const;

export function mountSvg(host: HTMLElement, svg: SVGSVGElement, root: SvgElement): ShadowRoot {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SHADOW_STYLE;
  const live = document.importNode(svg, true);
  const framed = framedRoot(root);
  for (const name of live.getAttributeNames()) if (attrOf(framed, name) === undefined) live.removeAttribute(name);
  for (const [name, value] of framed.attrs) if (live.getAttribute(name) !== value) live.setAttribute(name, value);
  shadow.replaceChildren(style, live);
  return shadow;
}

const svgIn = (shadow: ShadowRoot) => shadow.querySelector("svg");
const rootMatrix = (shadow: ShadowRoot): DOMMatrix | null => (svgIn(shadow) as SVGSVGElement | null)?.getScreenCTM() ?? null;
const parentMatrix = (shadow: ShadowRoot, key: string) =>
  (liveAt(shadow, key)?.parentElement as unknown as SVGGraphicsElement | null)?.getScreenCTM?.() ?? null;

export function liveAt(shadow: ShadowRoot, key: string): SVGGraphicsElement | null {
  let element: Element | null = svgIn(shadow);
  for (const part of key.split(".")) {
    element = element?.children[Number(part)] ?? null;
    if (!element) return null;
  }
  return element as SVGGraphicsElement;
}

export function syncLive(shadow: ShadowRoot, root: SvgElement, layers: SvgLayer[], edits: LayerEdits) {
  const edited = applyLayerEdits(root, edits);
  for (const layer of layers) {
    const live = liveAt(shadow, layer.key);
    const want = elementAt(edited, layer.key);
    if (!live || !want) continue;
    for (const name of SYNCED) {
      const value = attrOf(want, name);
      if (value === undefined) live.removeAttribute(name);
      else if (live.getAttribute(name) !== value) live.setAttribute(name, value);
    }
    for (const slot of layer.texts) {
      const text = liveAt(shadow, slot.key);
      const value = edits.texts[slot.key] ?? slot.text;
      if (text && text.textContent !== value) text.textContent = value;
    }
  }
}

export function layersAtPoint(shadow: ShadowRoot, layers: SvgLayer[], x: number, y: number): Set<string> {
  const byElement = new Map<Element, SvgLayer>();
  for (const layer of layers) {
    const live = liveAt(shadow, layer.key);
    if (live) byElement.set(live, layer);
  }
  const found = new Set<string>();
  for (const hit of shadow.elementsFromPoint(x, y)) {
    for (let element: Element | null = hit; element; element = element.parentElement) {
      const layer = byElement.get(element);
      if (layer) found.add(layer.key);
    }
  }
  return found;
}

export function screenToView(shadow: ShadowRoot): { point: (x: number, y: number) => { x: number; y: number }; scale: number } | null {
  const m = rootMatrix(shadow)?.inverse();
  if (!m) return null;
  return { point: (x, y) => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f }), scale: Math.hypot(m.a, m.b) };
}

export function moveToView(shadow: ShadowRoot, key: string, move: { x: number; y: number }): { x: number; y: number } {
  const toScreen = parentMatrix(shadow, key);
  const fromScreen = rootMatrix(shadow)?.inverse();
  if (!toScreen || !fromScreen) return move;
  const m = fromScreen.multiply(toScreen);
  return { x: m.a * move.x + m.c * move.y, y: m.b * move.x + m.d * move.y };
}

export function viewRectToScreen(shadow: ShadowRoot, rect: { x: number; y: number; width: number; height: number }): DOMRect | null {
  const m = rootMatrix(shadow);
  if (!m) return null;
  const corners = [
    [rect.x, rect.y], [rect.x + rect.width, rect.y], [rect.x, rect.y + rect.height], [rect.x + rect.width, rect.y + rect.height],
  ].map(([x, y]) => ({ x: m.a * x! + m.c * y! + m.e, y: m.b * x! + m.d * y! + m.f }));
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return new DOMRect(Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
}

export function layerRect(shadow: ShadowRoot, key: string): DOMRect | null {
  const rect = liveAt(shadow, key)?.getBoundingClientRect();
  return rect && rect.width + rect.height > 0 ? rect : null;
}

export function screenToParent(shadow: ShadowRoot, key: string): ((dx: number, dy: number) => { x: number; y: number }) | null {
  const m = parentMatrix(shadow, key)?.inverse();
  return m ? (dx, dy) => ({ x: m.a * dx + m.c * dy, y: m.b * dx + m.d * dy }) : null;
}
