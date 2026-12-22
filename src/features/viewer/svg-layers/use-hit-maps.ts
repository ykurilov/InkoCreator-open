import { useEffect, useRef, useState } from "react";
import { applyLayerEdits, NO_EDITS, type SvgElement, type SvgLayer } from "@shared/svg-layers";
import { renderHitMap, type HitMap } from "./hit-map";

const TEXT_SETTLE_MS = 300;
type Ready = { root: SvgElement; layers: SvgLayer[] };
const textsOf = (layer: SvgLayer, texts: Record<string, string>) => Object.fromEntries(layer.texts.map((slot) => [slot.key, texts[slot.key] ?? slot.text]));

export function useHitMaps(ready: Ready | null, texts: Record<string, string>): ReadonlyMap<string, HitMap | null> {
  const [maps, setMaps] = useState<ReadonlyMap<string, HitMap | null>>(() => new Map());
  const drawn = useRef(new Map<string, string>());
  const first = useRef(true);

  useEffect(() => {
    drawn.current = new Map();
    first.current = true;
    setMaps(new Map());
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const todo = ready.layers
      .map((layer) => ({ layer, layerTexts: textsOf(layer, texts) }))
      .filter(({ layer, layerTexts }) => drawn.current.get(layer.key) !== JSON.stringify(layerTexts));
    if (!todo.length) return;
    const delay = first.current ? 0 : TEXT_SETTLE_MS;
    first.current = false;
    const timer = window.setTimeout(async () => {
      for (const { layer, layerTexts } of todo) {
        if (cancelled) return;
        const shown = applyLayerEdits(ready.root, { ...NO_EDITS, hidden: { [layer.key]: false }, texts: layerTexts });
        const map = await renderHitMap(shown, ready.layers, layer.key);
        if (cancelled) return;
        drawn.current.set(layer.key, JSON.stringify(layerTexts));
        setMaps((current) => new Map(current).set(layer.key, map));
      }
    }, delay);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [ready, texts]);

  return maps;
}
