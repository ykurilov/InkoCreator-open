// Разбор и запись SVG без браузера: одно дерево на клиенте и сервере.

export type SvgText = { type: "text"; value: string };
export type SvgElement = { type: "element"; name: string; attrs: [string, string][]; children: SvgNode[] };
export type SvgNode = SvgElement | SvgText;

const MAX_DEPTH = 256;
export const MAX_ELEMENTS = 100_000;
const MAX_ATTRS = 256;

export class SvgTooComplex extends Error {}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] !== "#") return NAMED[body] ?? whole;
    const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return !Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "" : String.fromCodePoint(code);
  });
}

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r";

export function parseSvg(text: string): SvgElement | null {
  const top: SvgElement = { type: "element", name: "#document", attrs: [], children: [] };
  const stack: SvgElement[] = [top];
  let count = 0;
  let i = 0;
  const n = text.length;
  const skip = (pos: number) => { while (pos < n && isSpace(text[pos]!)) pos += 1; return pos; };
  const addText = (value: string) => {
    if (!value) return;
    const parent = stack.at(-1)!;
    const last = parent.children.at(-1);
    if (last?.type === "text") last.value += value;
    else parent.children.push({ type: "text", value });
  };

  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) { addText(decodeEntities(text.slice(i))); break; }
    if (lt > i) addText(decodeEntities(text.slice(i, lt)));
    i = lt;
    if (text.startsWith("<!--", i)) { const e = text.indexOf("-->", i + 4); i = e < 0 ? n : e + 3; continue; }
    if (text.startsWith("<![CDATA[", i)) { const e = text.indexOf("]]>", i + 9); addText(text.slice(i + 9, e < 0 ? n : e)); i = e < 0 ? n : e + 3; continue; }
    if (text.startsWith("<!", i)) {
      let k = i + 2;
      while (k < n && text[k] !== ">" && text[k] !== "[") k += 1;
      if (k < n && text[k] === "[") {
        const end = text.indexOf("]", k + 1);
        const after = end < 0 ? -1 : text.indexOf(">", end + 1);
        i = after < 0 ? n : after + 1;
      } else i = k >= n ? n : k + 1;
      continue;
    }
    if (text.startsWith("<?", i)) { const e = text.indexOf("?>", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (text[i + 1] === "/") {
      const e = text.indexOf(">", i);
      const name = text.slice(i + 2, e < 0 ? n : e).trim();
      i = e < 0 ? n : e + 1;
      if (name) for (let k = stack.length - 1; k > 0; k -= 1) if (stack[k]!.name === name) { stack.length = k; break; }
      continue;
    }

    let j = i + 1;
    while (j < n && !isSpace(text[j]!) && text[j] !== "/" && text[j] !== ">") j += 1;
    const name = text.slice(i + 1, j);
    if (!name) { addText("<"); i += 1; continue; }
    const attrs: [string, string][] = [];
    const seen = new Set<string>();
    let selfClosing = false;
    let closed = false;
    while (j < n) {
      j = skip(j);
      if (j >= n) break;
      if (text[j] === ">") { j += 1; closed = true; break; }
      if (text[j] === "/" && text[j + 1] === ">") { j += 2; selfClosing = closed = true; break; }
      if (text[j] === "/") { j += 1; continue; }
      let k = j;
      while (k < n && !isSpace(text[k]!) && text[k] !== "=" && text[k] !== "/" && text[k] !== ">") k += 1;
      const attrName = text.slice(j, k);
      j = skip(k);
      let value = "";
      if (text[j] === "=") {
        j = skip(j + 1);
        const q = text[j];
        if (q === '"' || q === "'") {
          const e = text.indexOf(q, j + 1);
          value = text.slice(j + 1, e < 0 ? n : e);
          j = e < 0 ? n : e + 1;
        } else {
          let e = j;
          while (e < n && !isSpace(text[e]!) && text[e] !== ">") e += 1;
          value = text.slice(j, e);
          j = e;
        }
      }
      if (!attrName) continue;
      if (seen.size >= MAX_ATTRS) throw new SvgTooComplex();
      if (!seen.has(attrName)) { seen.add(attrName); attrs.push([attrName, decodeEntities(value)]); }
    }
    i = j;
    if (!closed && j >= n) selfClosing = true;
    if (++count > MAX_ELEMENTS || stack.length > MAX_DEPTH) throw new SvgTooComplex();
    const element: SvgElement = { type: "element", name, attrs, children: [] };
    stack.at(-1)!.children.push(element);
    if (!selfClosing) stack.push(element);
  }
  return top.children.find((node): node is SvgElement => node.type === "element") ?? null;
}

const escapeText = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (v: string) => escapeText(v).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;").replace(/\t/g, "&#9;");

export function serializeSvg(root: SvgElement): string {
  const out: string[] = [];
  const write = (node: SvgNode) => {
    if (node.type === "text") { out.push(escapeText(node.value)); return; }
    out.push("<", node.name);
    for (const [name, value] of node.attrs) out.push(" ", name, '="', escapeAttr(value), '"');
    if (node.children.length === 0) { out.push("/>"); return; }
    out.push(">");
    for (const child of node.children) write(child);
    out.push("</", node.name, ">");
  };
  write(root);
  return out.join("");
}

export const attrOf = (el: SvgElement, name: string): string | undefined => el.attrs.find(([k]) => k === name)?.[1];
export const elementChildren = (el: SvgElement): SvgElement[] => el.children.filter((n): n is SvgElement => n.type === "element");
