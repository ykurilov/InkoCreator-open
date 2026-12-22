import { attrVerdict, isAllowedElement, stylesheetVerdict, SVG_NAMESPACE, XLINK_NAMESPACE, type SvgElement } from "@shared/svg-layers";

export type DomNode = {
  nodeType: number;
  namespaceURI?: string | null;
  localName?: string;
  attributes?: ArrayLike<{ name: string; value: string }>;
  childNodes?: ArrayLike<DomNode>;
  textContent: string | null;
};

const ROOT_NAMESPACES: Record<string, string> = { xmlns: SVG_NAMESPACE, "xmlns:xlink": XLINK_NAMESPACE };

export function matchesCleanTree(dom: DomNode, tree: SvgElement, root = true): boolean {
  if (dom.nodeType !== 1 || dom.namespaceURI !== SVG_NAMESPACE || dom.localName !== tree.name || !isAllowedElement(tree.name)) return false;
  const ownNs = (name: string, value: string) => root && ROOT_NAMESPACES[name] === value;
  const attrs = Array.from(dom.attributes ?? []).filter((a) => !ownNs(a.name, a.value));
  const mine = tree.attrs.filter(([name, value]) => !ownNs(name, value));
  if (attrs.length !== mine.length) return false;
  for (const attr of attrs) {
    const own = mine.find(([name]) => name === attr.name);
    if (!own || own[1] !== attr.value || attrVerdict(tree.name, attr.name, attr.value) !== attr.value) return false;
  }
  const children = Array.from(dom.childNodes ?? []);
  if (children.length !== tree.children.length) return false;
  return children.every((child, i) => {
    const expected = tree.children[i]!;
    if (child.nodeType === 3) {
      return expected.type === "text" && child.textContent === expected.value && (tree.name !== "style" || stylesheetVerdict(expected.value) === expected.value);
    }
    return expected.type === "element" && matchesCleanTree(child, expected, false);
  });
}

export function parseCheckedSvg(svg: string, tree: SvgElement): SVGSVGElement | null {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const element = doc.documentElement;
  if (!(element instanceof SVGSVGElement) || doc.getElementsByTagName("parsererror").length > 0) return null;
  return matchesCleanTree(element as unknown as DomNode, tree) ? element : null;
}
