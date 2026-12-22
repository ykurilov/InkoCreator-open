// Кадрирование: общие правила для экрана и сервера.

export type CropFrame = { left: number; top: number; width: number; height: number };
export type CropSize = { width: number; height: number };

export const CROP_MIN_SIDE = 16;
export const CROP_SMALL_LONG_SIDE = 1024;

export function clampCropFrame(frame: CropFrame, image: CropSize): CropFrame | null {
  if (![frame.left, frame.top, frame.width, frame.height].every(Number.isFinite)) return null;
  const left = Math.max(0, Math.round(frame.left));
  const top = Math.max(0, Math.round(frame.top));
  const right = Math.min(image.width, Math.round(frame.left + frame.width));
  const bottom = Math.min(image.height, Math.round(frame.top + frame.height));
  return right - left < CROP_MIN_SIDE || bottom - top < CROP_MIN_SIDE ? null : { left, top, width: right - left, height: bottom - top };
}

export const isWholeImage = (frame: CropFrame, image: CropSize) =>
  frame.left === 0 && frame.top === 0 && frame.width === image.width && frame.height === image.height;
export const isSmallCrop = (size: CropSize) => Math.max(size.width, size.height) < CROP_SMALL_LONG_SIDE;

export const CROP_RATIO_IDS = ["1:1", "4:5", "3:4", "2:3", "9:16", "3:2", "4:3", "16:9"] as const;
export const CROP_ASPECTS = [
  { id: "free", label: "Свободно" },
  { id: "original", label: "Как у картинки" },
  { id: "1:1", label: "1:1" },
  { id: "4:5", label: "4:5" },
  { id: "3:4", label: "3:4" },
  { id: "2:3", label: "2:3" },
  { id: "9:16", label: "9:16" },
  { id: "3:2", label: "3:2" },
  { id: "4:3", label: "4:3" },
  { id: "16:9", label: "16:9" },
] as const;
export type CropAspectId = (typeof CROP_ASPECTS)[number]["id"];

export function aspectRatioOf(id: CropAspectId, image: CropSize): number | null {
  if (id === "free") return null;
  if (id === "original") return image.width / image.height;
  const [w, h] = id.split(":").map(Number);
  return w! / h!;
}
