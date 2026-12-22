import type { CropFrame } from "@shared/crop";
import { EditImageError, editImageFile, imageSizeOf, openImage as open, type EditedImage } from "../image-edit/pixels.ts";
import { mainFace } from "../character-sheets/face-detection.ts";
import { faceFrame } from "../character-sheets/framing.ts";

// Кадрирование: пиксели кадра берутся из оригинала как есть (общая правка — image-edit/pixels.ts).
// Крупный план — кадр вокруг найденного лица той же раскладкой, что у карты персонажа: от волос до шеи, лицо целиком.

/** Лицо ищется на уменьшенной копии: детектору хватает, а несжатая копия 70 Мп — сотни мегабайт. */
const DETECT_SIDE = 2400;
/** Крупный план чуть свободнее ячейки карты персонажа: пышным волосам нужен запас над макушкой. */
const CLOSE_UP_ZOOM = 1.15;

/** Файл не читается как картинка или кадр выходит за неё. */
export const CropImageError = EditImageError;
export { imageSizeOf };

export type CroppedImage = EditedImage;

/** Вырезать кадр (в пикселях повёрнутой как надо картинки). JPEG остаётся JPEG, остальное — PNG без потерь. */
export const cropImageFile = (data: Buffer, frame: CropFrame): Promise<CroppedImage> => editImageFile(data, { frame });

export type CloseUp = { zoom?: number; aspect?: number };

/** Кадр крупного плана по главному лицу фото; лица нет — null. Одно и то же фото — один и тот же кадр. */
export async function closeUpFrame(data: Buffer, closeUp: CloseUp): Promise<CropFrame | null> {
  const size = await imageSizeOf(data);
  let small: { data: Buffer; width: number; height: number };
  try {
    const { data: rgb, info } = await open(data)
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .resize({ width: DETECT_SIDE, height: DETECT_SIDE, fit: "inside", withoutEnlargement: true })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
    small = { data: rgb, width: info.width, height: info.height };
  } catch {
    throw new CropImageError("Файл не читается как картинка");
  }
  const face = await mainFace(small);
  if (!face) return null;
  const scale = size.width / small.width;
  const original = {
    x: face.x * scale,
    y: face.y * scale,
    width: face.width * scale,
    height: face.height * scale,
    noseX: face.noseX * scale,
    score: face.score,
  };
  return faceFrame(original, size, { zoom: CLOSE_UP_ZOOM * (closeUp.zoom ?? 1), aspect: closeUp.aspect });
}
