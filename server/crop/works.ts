// Кадрирование своей картинки в новую работу ленты (бесплатно).
import { CROP_LABEL, CROP_MODEL_ID, type CropImageOutput } from "@shared/api/crop";
import { clampCropFrame, isWholeImage, type CropFrame, type CropSize } from "@shared/crop";
import type { AppDeps } from "../deps.ts";
import { loadEditSource, notImage, saveEditWork, sourceIdOf, type EditOrigin, type EditSource } from "../image-edit/works.ts";
import { closeUpFrame, CropImageError, cropImageFile, imageSizeOf, type CloseUp } from "./pixels.ts";

export type CropSource = EditSource;
export type CropAsk = { frame: CropFrame } | { area: CropFrame } | { face: CloseUp };
export type CropOrigin = EditOrigin;
type CropError = Extract<CropImageOutput, { status: "error" }>;
export type CropDone = Extract<CropImageOutput, { status: "ok" }>;

const failed = (code: CropError["code"], message: string): CropError => ({ status: "error", code, message });

async function frameOf(data: Buffer, size: CropSize, ask: CropAsk): Promise<CropFrame | CropError> {
  if ("face" in ask) {
    const found = await closeUpFrame(data, ask.face);
    if (!found) return failed("face_not_found", "Лицо на картинке не найдено. Посмотри на картинку и задай область сам: frame.kind = area");
    return isWholeImage(found, size) ? failed("whole_image", "Лицо и так занимает всю картинку: обрезать нечего") : found;
  }
  const asked = "frame" in ask ? ask.frame : { left: ask.area.left * size.width, top: ask.area.top * size.height, width: ask.area.width * size.width, height: ask.area.height * size.height };
  const frame = clampCropFrame(asked, size);
  if (!frame) return failed("too_small", "Кадр слишком мелкий или мимо картинки");
  return isWholeImage(frame, size) ? failed("whole_image", "Кадр — вся картинка: обрезать нечего") : frame;
}

export async function cropToWork(deps: AppDeps, userId: string, source: CropSource, ask: CropAsk, origin: CropOrigin): Promise<CropDone | CropError> {
  const loaded = await loadEditSource(deps, userId, source);
  if ("status" in loaded) return loaded;
  let size: CropSize, cropped: Awaited<ReturnType<typeof cropImageFile>>, frame: CropFrame;
  try {
    size = await imageSizeOf(loaded.data);
    const chosen = await frameOf(loaded.data, size, ask);
    if ("status" in chosen) return chosen;
    frame = chosen;
    cropped = await cropImageFile(loaded.data, frame);
  } catch (error) {
    if (error instanceof CropImageError) return notImage(sourceIdOf(source));
    throw error;
  }
  const saved = await saveEditWork(deps, userId, loaded, { modelId: CROP_MODEL_ID, file: cropped.data, params: { crop: frame }, label: CROP_LABEL }, origin);
  return { status: "ok", resultId: saved.resultId, width: saved.width, height: saved.height, frame, source: size };
}
