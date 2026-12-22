import type { Pixels } from "@shared/photo-edit/pixels";

export { histogramOf } from "@shared/photo-edit/stats";
export const HISTOGRAM_SIDE = 256;

export function fitInside(width: number, height: number, side: number) {
  const fit = Math.min(1, side / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) };
}

export function shrinkNearest(pixels: Pixels, side: number): Pixels {
  const { width, height } = fitInside(pixels.width, pixels.height, side);
  if (width === pixels.width && height === pixels.height) return pixels;
  const ch = pixels.channels;
  const data = new Uint8ClampedArray(width * height * ch);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(pixels.height - 1, Math.floor(((y + 0.5) * pixels.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(pixels.width - 1, Math.floor(((x + 0.5) * pixels.width) / width));
      const from = (sy * pixels.width + sx) * ch;
      for (let c = 0; c < ch; c += 1) data[(y * width + x) * ch + c] = pixels.data[from + c]!;
    }
  }
  return { data, width, height, channels: ch };
}
