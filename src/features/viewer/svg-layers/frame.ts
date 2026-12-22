import type { SvgElement } from "@shared/svg-layers";

const ROOT_FRAME_ATTRS = new Set(["width", "height", "x", "y", "overflow", "transform", "style", "clip", "clip-path", "mask", "filter"]);
const FRAME_RULES = ["display:block", "position:static", "max-width:none", "max-height:none", "margin:0", "padding:0", "border:0", "overflow:hidden", "transform:none", "translate:none", "scale:none", "rotate:none"];
const frameStyle = (w: string, h: string) => [...FRAME_RULES, `width:${w}`, `height:${h}`].map((d) => `${d} !important`).join(";");

export function framedRoot(root: SvgElement, size?: { width: number; height: number }): SvgElement {
  const attrs = root.attrs.filter(([name]) => !ROOT_FRAME_ATTRS.has(name));
  if (size) attrs.push(["width", String(size.width)], ["height", String(size.height)]);
  attrs.push(["style", size ? frameStyle(`${size.width}px`, `${size.height}px`) : frameStyle("100%", "100%")]);
  return { ...root, attrs };
}
