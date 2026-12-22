// Слои SVG (редактор слоёв в просмотре): вычистка, разбор на слои и правки — одно правило для браузера и сервера.

export { cleanSvg, embeddedImages, SVG_LAYERS_MAX_BYTES, attrVerdict, isAllowedElement, stylesheetVerdict, SVG_NAMESPACE, XLINK_NAMESPACE, type CleanSvg } from "./clean.ts";
export { attrOf, elementChildren, parseSvg, serializeSvg, type SvgElement, type SvgNode, type SvgText } from "./parse.ts";
export {
  applyLayerEdits,
  elementAt,
  findLayers,
  isUnchanged,
  meaningfulEdits,
  movedTransform,
  NO_EDITS,
  type LayerEdits,
  type SvgLayer,
  type SvgTextSlot,
} from "./layers.ts";
