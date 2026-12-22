// Проверка расположения неба: отсеивает ровный фон за предметами.
import type { AreaMaskImage } from "@shared/photo-edit/pixels";

const EDGE_BAND = 0.1, MAX_BOTTOM = 0.8, BLOCKING_RUN = 0.05, MAX_UNDER = 0.5;

export function skyLayoutIsPlausible(mask: AreaMaskImage): boolean {
  const { data, width, height } = mask;
  const band = Math.max(1, Math.floor(height * EDGE_BAND));
  const blockingRun = Math.max(1, Math.round(height * BLOCKING_RUN));
  let top = 0, bottom = 0, sky = 0, under = 0;
  for (let x = 0; x < width; x += 1) {
    let run = 0, blocked = false;
    for (let y = 0; y < height; y += 1) {
      if (data[y * width + x]! >= 128) {
        sky += 1;
        if (y < band) top += 1;
        if (y >= height - band) bottom += 1;
        if (blocked) under += 1;
        run = 0;
      } else if (++run >= blockingRun) blocked = true;
    }
  }
  if (sky === 0) return false;
  const topShare = top / (band * width), bottomShare = bottom / (band * width);
  return bottomShare < topShare && bottomShare <= MAX_BOTTOM && under / sky <= MAX_UNDER;
}
