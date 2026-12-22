// Кадрирование лица и тела для карты персонажа по найденному лицу.
import type { FaceBox } from "./face-detection.ts";

export type Frame = { left: number; top: number; width: number; height: number };
export type FaceFraming = { zoom?: number; shiftX?: number; shiftY?: number; aspect?: number };
export type BodyFraming = { width?: number; shiftX?: number; shiftY?: number };

export const FACE_ASPECT = 4 / 5;
export const BODY_ASPECT = { min: 0.34, max: 0.61 } as const;

const ABOVE_FACE = 0.5, FACE_FRAME_HEIGHT = 1.9, BODY_WIDTH = 3.4, TURN_SHIFT = 0.6;
type Size = { width: number; height: number };

const headCenterX = (face: FaceBox) => {
  const center = face.x + face.width / 2;
  return center + (center - face.noseX) * TURN_SHIFT;
};
const within = (start: number, length: number, limit: number) => Math.min(Math.max(0, start), limit - length);

function rounded(left: number, top: number, width: number, height: number, image: Size): Frame {
  const w = Math.min(image.width, Math.max(1, Math.round(width)));
  const h = Math.min(image.height, Math.max(1, Math.round(height)));
  return { left: Math.round(within(left, w, image.width)), top: Math.round(within(top, h, image.height)), width: w, height: h };
}

export function faceFrame(face: FaceBox, image: Size, adjust: FaceFraming = {}): Frame {
  const zoom = adjust.zoom ?? 1;
  let height = face.height * FACE_FRAME_HEIGHT * zoom;
  let width = height * (adjust.aspect ?? FACE_ASPECT);
  const fit = Math.min(1, image.width / width, image.height / height);
  height *= fit;
  width *= fit;
  const faceCenterY = face.y + face.height / 2;
  const top = faceCenterY - (faceCenterY - (face.y - face.height * ABOVE_FACE)) * zoom * fit + (adjust.shiftY ?? 0) * height;
  const left = headCenterX(face) - width / 2 + (adjust.shiftX ?? 0) * width;
  return rounded(left, top, width, height, image);
}

export function bodyFrame(face: FaceBox, image: Size, adjust: BodyFraming = {}): Frame {
  const top = Math.max(0, face.y - face.height * ABOVE_FACE + (adjust.shiftY ?? 0) * image.height);
  let height = image.height - top;
  let width = Math.min(image.width, face.height * BODY_WIDTH * (adjust.width ?? 1));
  if (width < height * BODY_ASPECT.min) {
    width = Math.min(image.width, height * BODY_ASPECT.min);
    height = Math.min(height, width / BODY_ASPECT.min);
  }
  if (width > height * BODY_ASPECT.max) width = height * BODY_ASPECT.max;
  return rounded(headCenterX(face) - width / 2 + (adjust.shiftX ?? 0) * width, top, width, height, image);
}
