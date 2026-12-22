import { CROP_MIN_SIDE, type CropFrame, type CropSize } from "@shared/crop";

export type CropHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function initialFrame(image: CropSize, ratio: number | null): CropFrame {
  if (ratio === null) return { left: 0, top: 0, width: image.width, height: image.height };
  const width = Math.min(image.width, image.height * ratio);
  const height = width / ratio;
  return { left: (image.width - width) / 2, top: (image.height - height) / 2, width, height };
}

export const moveFrame = (start: CropFrame, dx: number, dy: number, image: CropSize): CropFrame => ({
  ...start,
  left: clamp(start.left + dx, 0, image.width - start.width),
  top: clamp(start.top + dy, 0, image.height - start.height),
});

export function resizeFrame(start: CropFrame, handle: CropHandle, dx: number, dy: number, ratio: number | null, image: CropSize): CropFrame {
  const right = start.left + start.width;
  const bottom = start.top + start.height;
  if (ratio === null) {
    const left = handle.includes("w") ? clamp(start.left + dx, 0, right - CROP_MIN_SIDE) : start.left;
    const r = handle.includes("e") ? clamp(right + dx, left + CROP_MIN_SIDE, image.width) : right;
    const top = handle.includes("n") ? clamp(start.top + dy, 0, bottom - CROP_MIN_SIDE) : start.top;
    const b = handle.includes("s") ? clamp(bottom + dy, top + CROP_MIN_SIDE, image.height) : bottom;
    return { left, top, width: r - left, height: b - top };
  }
  const minWidth = Math.max(CROP_MIN_SIDE, CROP_MIN_SIDE * ratio);
  const horizontal = handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0;
  const vertical = handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0;

  if (horizontal && vertical) {
    const roomW = horizontal > 0 ? image.width - start.left : right;
    const roomH = vertical > 0 ? image.height - start.top : bottom;
    const width = clamp(Math.max(start.width + horizontal * dx, (start.height + vertical * dy) * ratio), minWidth, Math.min(roomW, roomH * ratio));
    const height = width / ratio;
    return { left: horizontal > 0 ? start.left : right - width, top: vertical > 0 ? start.top : bottom - height, width, height };
  }
  if (horizontal) {
    const room = horizontal > 0 ? image.width - start.left : right;
    const width = clamp(start.width + horizontal * dx, minWidth, Math.min(room, image.height * ratio));
    const height = width / ratio;
    return { left: horizontal > 0 ? start.left : right - width, top: clamp(start.top + start.height / 2 - height / 2, 0, image.height - height), width, height };
  }
  const room = vertical > 0 ? image.height - start.top : bottom;
  const height = clamp(start.height + vertical * dy, minWidth / ratio, Math.min(room, image.width / ratio));
  const width = height * ratio;
  return { left: clamp(start.left + start.width / 2 - width / 2, 0, image.width - width), top: vertical > 0 ? start.top : bottom - height, width, height };
}

export function withAspect(frame: CropFrame, ratio: number | null, image: CropSize): CropFrame {
  if (ratio === null) return frame;
  const rawW = Math.sqrt(frame.width * frame.height * ratio);
  const rawH = rawW / ratio;
  const fit = Math.min(1, image.width / rawW, image.height / rawH);
  const width = rawW * fit;
  const height = rawH * fit;
  return { left: clamp(frame.left + frame.width / 2 - width / 2, 0, image.width - width), top: clamp(frame.top + frame.height / 2 - height / 2, 0, image.height - height), width, height };
}

export function pixelFrame(frame: CropFrame, image: CropSize): CropFrame | null {
  const width = Math.min(image.width, Math.round(frame.width));
  const height = Math.min(image.height, Math.round(frame.height));
  if (width < CROP_MIN_SIDE || height < CROP_MIN_SIDE) return null;
  return { left: clamp(Math.round(frame.left), 0, image.width - width), top: clamp(Math.round(frame.top), 0, image.height - height), width, height };
}
