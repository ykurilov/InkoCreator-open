import { useEffect, useRef, useState } from "react";
import { maskPlanes, prepareMasks, type AreaMaskImages } from "@shared/photo-edit/masks";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import type { Mask } from "@shared/photo-edit/recipe";
import { decodeGrayMask, decodePixels, makeCanvas } from "../editor-shared";

const THUMB_LONG = 72;
const DEBOUNCE_MS = 150;

function thumbOf(weights: Float32Array, index: number, count: number, source: Pixels): string {
  const { canvas, ctx } = makeCanvas(source.width, source.height);
  const image = ctx!.createImageData(source.width, source.height);
  for (let p = 0; p < source.width * source.height; p += 1) {
    const luma = (source.data[p * 4]! * 0.3 + source.data[p * 4 + 1]! * 0.59 + source.data[p * 4 + 2]! * 0.11) * 0.25;
    image.data[p * 4] = image.data[p * 4 + 1] = image.data[p * 4 + 2] = Math.round(luma + (255 - luma) * weights[p * count + index]!);
    image.data[p * 4 + 3] = 255;
  }
  ctx!.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

export function useMaskThumbs(src: string | null, masks: readonly Mask[], urls: Record<string, string>): Record<string, string> {
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const source = useRef<Promise<Pixels | null> | null>(null);
  const areas = useRef(new Map<string, Promise<AreaMaskImage | null>>());

  useEffect(() => {
    source.current = src ? decodePixels(src, THUMB_LONG, false).catch(() => null) : Promise.resolve(null);
  }, [src]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      const pixels = await source.current;
      if (!pixels || cancelled) return;
      const loaded: Record<string, AreaMaskImage | undefined> = {};
      for (const [id, url] of Object.entries(urls)) {
        if (!areas.current.has(id)) areas.current.set(id, decodeGrayMask(url, 256).catch(() => null));
        loaded[id] = (await areas.current.get(id)) ?? undefined;
      }
      if (cancelled || !masks.length) return setThumbs({});
      const weights = maskPlanes(prepareMasks(masks, pixels, loaded as AreaMaskImages), pixels);
      setThumbs(Object.fromEntries(masks.map((mask, index) => [mask.id, thumbOf(weights, index, masks.length, pixels)])));
    }, DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [masks, urls]);

  return thumbs;
}
