// Раскладка карты персонажа: сетка лиц слева и панель тела справа.
import sharp from "sharp";
import { REFERENCE_LIMITS } from "@shared/limits";
import { mainFace } from "./face-detection.ts";
import { BODY_ASPECT, bodyFrame, faceFrame, type BodyFraming, type FaceFraming, type Frame } from "./framing.ts";

const MARGIN = 40;
const GAP = 24;
const FACE = { width: 540, height: 675 };
const BODY_HEIGHT = FACE.height * 2 + GAP;
const BODY = { width: 824, height: BODY_HEIGHT };
const GRID_WIDTH = FACE.width * 2 + GAP;
const WHITE = { r: 255, g: 255, b: 255 };
const WORK_SIDE = 2400;

const sheetWidth = (bodyWidth: number, gridWidth: number = GRID_WIDTH) => MARGIN * 2 + gridWidth + GAP + bodyWidth;
const bodyWidthFor = (aspect: number) => Math.round(BODY_HEIGHT * Math.min(BODY_ASPECT.max, Math.max(BODY_ASPECT.min, aspect)));

export const SHEET_LAYOUT = {
  margin: MARGIN, gap: GAP, face: FACE, body: BODY,
  width: sheetWidth(BODY.width),
  minWidth: sheetWidth(bodyWidthFor(BODY_ASPECT.min)),
  maxWidth: sheetWidth(bodyWidthFor(BODY_ASPECT.max)),
  height: MARGIN * 2 + BODY_HEIGHT,
} as const;

export const MAX_SHEET_FACES = 4;
type Cell = { left: number; top: number; width: number; height: number };

export function faceGrid(count: number): { cells: Cell[]; width: number } {
  const at = (col: number, row: number, shift = 0): Cell => ({ left: col * (FACE.width + GAP) + shift, top: row * (FACE.height + GAP), ...FACE });
  if (count === 1) {
    const width = Math.round(BODY_HEIGHT * (FACE.width / FACE.height));
    return { cells: [{ left: 0, top: 0, width, height: BODY_HEIGHT }], width };
  }
  if (count === 2) return { cells: [at(0, 0), at(0, 1)], width: FACE.width };
  if (count === 3) return { cells: [at(0, 0), at(1, 0), at(0, 1, (FACE.width + GAP) / 2)], width: GRID_WIDTH };
  return { cells: [at(0, 0), at(1, 0), at(0, 1), at(1, 1)], width: GRID_WIDTH };
}

export class SheetPhotoError extends Error {
  constructor(readonly index: number) { super(`Фото ${index + 1} не читается как картинка`); }
}

export class FaceDetectorUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Сервис обработки временно недоступен, попробуйте позже", { cause });
    this.name = "FaceDetectorUnavailableError";
  }
}

export type SheetFraming = { faces?: (FaceFraming | undefined)[]; body?: BodyFraming };
type Upright = { data: Buffer; width: number; height: number };

async function upright(photo: Buffer, index: number): Promise<Upright> {
  try {
    const { data, info } = await sharp(photo, { limitInputPixels: REFERENCE_LIMITS.maxReferencePixels })
      .rotate().flatten({ background: WHITE })
      .resize({ width: WORK_SIDE, height: WORK_SIDE, fit: "inside", withoutEnlargement: true })
      .removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch {
    throw new SheetPhotoError(index);
  }
}

async function faceOf(photo: Upright) {
  try {
    return await mainFace(photo);
  } catch (error) {
    console.warn("Поиск лица для карты персонажа не сработал", error);
    throw new FaceDetectorUnavailableError(error);
  }
}

function tile(photo: Upright, frame: Frame | null, size: { width: number; height: number }) {
  const base = sharp(photo.data, { raw: { width: photo.width, height: photo.height, channels: 3 } });
  return (frame ? base.extract(frame) : base).resize({ ...size, fit: "cover", position: frame ? "centre" : sharp.strategy.attention }).png().toBuffer();
}

export async function composeCharacterSheet({ faces, body, framing = {} }: { faces: Buffer[]; body: Buffer; framing?: SheetFraming }) {
  if (faces.length < 1 || faces.length > MAX_SHEET_FACES) throw new Error(`Нужно от одного до ${MAX_SHEET_FACES} фото лиц, пришло ${faces.length}`);
  const grid = faceGrid(faces.length);
  const photos = await Promise.all([...faces, body].map((photo, index) => upright(photo, index)));
  const found = await Promise.all(photos.map(faceOf));

  const faceTiles = await Promise.all(
    grid.cells.map((cell, i) => {
      const photo = photos[i]!, face = found[i];
      return tile(photo, face ? faceFrame(face, photo, { ...framing.faces?.[i], aspect: cell.width / cell.height }) : null, { width: cell.width, height: cell.height });
    }),
  );
  const bodyPhoto = photos[faces.length]!, bodyFace = found[faces.length];
  const bodyCrop = bodyFace ? bodyFrame(bodyFace, bodyPhoto, framing.body) : null;
  const panel = { width: bodyCrop ? bodyWidthFor(bodyCrop.width / bodyCrop.height) : BODY.width, height: BODY_HEIGHT };
  const bodyTile = await tile(bodyPhoto, bodyCrop, panel);

  const width = sheetWidth(panel.width, grid.width);
  const data = await sharp({ create: { width, height: SHEET_LAYOUT.height, channels: 3, background: WHITE } })
    .composite([
      ...faceTiles.map((input, i) => ({ input, left: MARGIN + grid.cells[i]!.left, top: MARGIN + grid.cells[i]!.top })),
      { input: bodyTile, left: MARGIN + grid.width + GAP, top: MARGIN },
    ])
    .png()
    .toBuffer();
  return { data, width, height: SHEET_LAYOUT.height, faceFound: found.map(Boolean) };
}
