import { MIDDLE_BOX, PREVIEW_MAX, THUMB_MAX } from "@shared/image-sizes";

type CardImage = { thumbUrl: string | null; middleUrl?: string; previewUrl: string | null; width: number; height: number };

export function cardSrcSet(image: CardImage): string | undefined {
  if (!image.thumbUrl || !image.previewUrl) return undefined;
  const widthIn = (w: number, h = w) => Math.round(image.width * Math.min(1, w / image.width, h / image.height));
  const candidates: string[] = [];
  let widest = 0;
  for (const [url, width] of [
    [image.thumbUrl, widthIn(THUMB_MAX)],
    [image.middleUrl, widthIn(MIDDLE_BOX.width, MIDDLE_BOX.height)],
    [image.previewUrl, widthIn(PREVIEW_MAX)],
  ] as [string | undefined, number][]) {
    if (!url || width <= widest) continue;
    candidates.push(`${url} ${width}w`);
    widest = width;
  }
  return candidates.join(", ");
}
