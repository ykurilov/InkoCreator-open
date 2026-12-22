// Слой SVG-пометок плитками 512×512 для sharp().composite().
import type { OverlayOptions } from "sharp";
import { ANNOTATION_FONT } from "@shared/photo-edit/annotation-font";
import { keepDrawable } from "@shared/photo-edit/annotation-text";
import {
  annotationBounds, annotationPaths, annotationsSvg, annotationTouches, normalizeAnnotations,
  textDrawing, visibleMinimum, type Annotation, type AnnotationPath, type Bounds, type ImageSize,
} from "@shared/photo-edit/annotations";

type Region = { left: number; top: number; width: number; height: number };
type Drawn = { annotation: Annotation; bounds: Bounds; paths: AnnotationPath[]; glyphs: { d: string; bounds: Bounds }[] | null };

export const OVERLAY_TILE = 512;
const MARGIN = 1;
const meets = (a: Bounds, b: Bounds) => a.left - MARGIN < b.right && a.right + MARGIN > b.left && a.top - MARGIN < b.bottom && a.bottom + MARGIN > b.top;

export function annotationOverlay(annotations: readonly Annotation[] | undefined, image: ImageSize, region: Region): OverlayOptions[] {
  if (!annotations?.length) return [];
  const drawn = annotations.flatMap((annotation): Drawn[] => {
    if (annotation.kind === "text") {
      const text = textDrawing(annotation, image, ANNOTATION_FONT);
      return text ? [{ annotation, ...text }] : [];
    }
    const bounds = annotationBounds(annotation, image, ANNOTATION_FONT);
    return bounds ? [{ annotation, bounds, paths: annotationPaths(annotation, image, ANNOTATION_FONT), glyphs: null }] : [];
  });
  if (!drawn.length) return [];
  const box = {
    left: Math.max(region.left, Math.floor(Math.min(...drawn.map((d) => d.bounds.left))) - MARGIN),
    top: Math.max(region.top, Math.floor(Math.min(...drawn.map((d) => d.bounds.top))) - MARGIN),
    right: Math.min(region.left + region.width, Math.ceil(Math.max(...drawn.map((d) => d.bounds.right))) + MARGIN),
    bottom: Math.min(region.top + region.height, Math.ceil(Math.max(...drawn.map((d) => d.bounds.bottom))) + MARGIN),
  };
  for (const d of drawn) if (d.glyphs) d.glyphs = d.glyphs.filter((g) => meets(g.bounds, box));
  const overlay: OverlayOptions[] = [];
  for (let top = box.top; top < box.bottom; top += OVERLAY_TILE)
    for (let left = box.left; left < box.right; left += OVERLAY_TILE) {
      const tile = { left, top, width: Math.min(OVERLAY_TILE, box.right - left), height: Math.min(OVERLAY_TILE, box.bottom - top) };
      const edges = { left, top, right: left + tile.width, bottom: top + tile.height };
      const paths = drawn.flatMap((d): AnnotationPath[] => {
        if (!meets(d.bounds, edges)) return [];
        if (!d.glyphs) return annotationTouches(d.annotation, image, ANNOTATION_FONT, edges) ? d.paths : [];
        const near = d.glyphs.filter((g) => meets(g.bounds, edges));
        if (!near.length) return [];
        const letters = near.map((g) => g.d).join("");
        return d.paths.map((p) => ({ ...p, d: letters }));
      });
      if (paths.length) overlay.push({ input: Buffer.from(annotationsSvg(paths, tile)), left: left - region.left, top: top - region.top });
    }
  return overlay;
}

export function drawableAnnotations(annotations: readonly Annotation[] | undefined, image: ImageSize): Annotation[] | undefined {
  if (!annotations?.length) return undefined;
  const least = visibleMinimum(image);
  return normalizeAnnotations(annotations.map((n) =>
    n.kind === "text" ? { ...n, text: keepDrawable(n.text, ANNOTATION_FONT).text, size: Math.max(n.size, least.size) } : { ...n, width: Math.max(n.width, least.width) },
  ));
}
