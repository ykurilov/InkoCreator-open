import type { CropFrame, CropSize } from "@shared/crop";
import type { Point } from "@shared/photo-edit/recipe";

export type ScreenRect = { left: number; top: number; width: number; height: number };

export const toSource = (point: Point, rect: ScreenRect, frame: CropFrame, size: CropSize): Point => ({
  x: (frame.left + ((point.x - rect.left) / rect.width) * frame.width) / size.width,
  y: (frame.top + ((point.y - rect.top) / rect.height) * frame.height) / size.height,
});

export const toScreen = (point: Point, rect: ScreenRect, frame: CropFrame, size: CropSize): Point => ({
  x: rect.left + ((point.x * size.width - frame.left) / frame.width) * rect.width,
  y: rect.top + ((point.y * size.height - frame.top) / frame.height) * rect.height,
});
