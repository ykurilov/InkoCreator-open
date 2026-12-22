import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { FeedItem } from "@shared/api/feed";
import type { CropFrame } from "@shared/crop";
import { compileRecipe } from "@shared/photo-edit/compile";
import type { Histogram, Pixels } from "@shared/photo-edit/pixels";
import type { EditRecipe, Mask } from "@shared/photo-edit/recipe";
import { PreviewEngine, type PreviewView } from "./gl/preview-engine";

export type EditPreviewOptions = {
  frame: CropFrame;
  view: "frame" | "whole";
  maskUrls: Record<string, string>;
  showMask: string | null;
  before: boolean;
};

export type EditPreview = {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  canvasKey: number;
  state: "loading" | "ready" | "failed";
  histogram: Histogram | null;
  sample: () => Pixels | null;
  renderThumb: (recipe: EditRecipe, longSide: number) => Promise<string | null>;
};

const NO_MASKS: readonly Mask[] = [];
const isPhone = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

export function useEditPreview(item: FeedItem, recipe: EditRecipe, options: EditPreviewOptions): EditPreview {
  const [state, setState] = useState<EditPreview["state"]>("loading");
  const [histogram, setHistogram] = useState<Histogram | null>(null);
  const [canvasKey, setCanvasKey] = useState(0);
  const engine = useRef<PreviewEngine | null>(null);
  const waiting = useRef<((engine: PreviewEngine) => void)[]>([]);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [canvasRef] = useState<RefObject<HTMLCanvasElement | null>>(() => ({
    get current() { return canvas.current; },
    set current(element: HTMLCanvasElement | null) {
      canvas.current = element;
      engine.current?.setCanvas(element);
    },
  }));

  const edit = useMemo(() => compileRecipe(recipe), [recipe]);
  const frame = options.view === "whole" ? null : options.frame;
  const masks = recipe.masks ?? NO_MASKS;
  const view = useMemo<PreviewView>(
    () => ({ edit, masks, showMask: options.showMask, frame, before: options.before }),
    [edit, masks, options.showMask, frame, options.before],
  );
  const latest = useRef({ view, maskUrls: options.maskUrls });
  latest.current = { view, maskUrls: options.maskUrls };

  const src = item.previewUrl ?? item.thumbUrl;
  useEffect(() => {
    if (!src) return setState("failed");
    setState("loading");
    setHistogram(null);
    const current = new PreviewEngine({ state: setState, histogram: setHistogram, replaceCanvas: () => setCanvasKey((key) => key + 1) });
    engine.current = current;
    current.setCanvas(canvas.current);
    current.update(latest.current.view);
    current.setMaskUrls(latest.current.maskUrls);
    for (const resolve of waiting.current.splice(0)) resolve(current);
    void current.load(src, { width: item.width, height: item.height }, isPhone());
    return () => {
      current.dispose();
      if (engine.current === current) engine.current = null;
    };
  }, [src, item.width, item.height]);

  useEffect(() => { engine.current?.update(view); }, [view]);
  useEffect(() => { engine.current?.setMaskUrls(options.maskUrls); }, [options.maskUrls]);

  const sample = useCallback(() => engine.current?.sample(frame) ?? null, [frame]);
  const renderThumb = useCallback(async (thumbRecipe: EditRecipe, longSide: number) => {
    const ready = engine.current ?? (await new Promise<PreviewEngine>((resolve) => waiting.current.push(resolve)));
    return ready.renderThumb(compileRecipe(thumbRecipe), longSide);
  }, []);

  return { canvasRef, canvasKey, state, histogram, sample, renderThumb };
}
