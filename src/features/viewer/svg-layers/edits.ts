import { meaningfulEdits, type LayerEdits, type SvgElement, type SvgLayer } from "@shared/svg-layers";

export const isLayerHidden = (edits: LayerEdits, layer: SvgLayer) => edits.hidden[layer.key] ?? layer.hidden;
export const setLayerText = (edits: LayerEdits, slotKey: string, text: string): LayerEdits => ({ ...edits, texts: { ...edits.texts, [slotKey]: text } });

export function moveLayer(edits: LayerEdits, key: string, dx: number, dy: number): LayerEdits {
  const was = edits.moves[key] ?? { x: 0, y: 0 };
  return { ...edits, moves: { ...edits.moves, [key]: { x: was.x + dx, y: was.y + dy } } };
}

export const toggleLayer = (edits: LayerEdits, layer: SvgLayer): LayerEdits =>
  ({ ...edits, hidden: { ...edits.hidden, [layer.key]: !isLayerHidden(edits, layer) } });

export function layerChanged(root: SvgElement, edits: LayerEdits, layer: SvgLayer): boolean {
  const real = meaningfulEdits(root, edits);
  return layer.key in real.moves || layer.key in real.hidden || layer.texts.some((slot) => slot.key in real.texts);
}
