// Пиксели точных правок «Редактора»: кадр, цвет, рецепт 018 и сводка «Авто».
import sharp, { type OutputInfo, type Sharp } from "sharp";
import { applyColor, autoColor, colorStats, isNeutralColor, normalizeColor, type ColorPixels, type ColorSettings, type ColorStats } from "@shared/color";
import type { CropFrame, CropSize } from "@shared/crop";
import type { AreaMaskImages } from "@shared/photo-edit/masks";
import { isNeutralRecipe, normalizeRecipe, pixelRecipeOf, type EditRecipe } from "@shared/photo-edit/recipe";
import { annotationOverlay } from "./annotate.ts";
import { renderRecipe } from "./render.ts";

const MAX_PIXELS = 100_000_000;
const SUMMARY_SIDE = 512;
const KEEP_MS = 30_000;

export class EditImageError extends Error {}
export type EditedImage = { data: Buffer; width: number; height: number; format: "png" | "jpeg" };
export type ImageEdit = { frame?: CropFrame; color?: Partial<ColorSettings>; recipe?: EditRecipe; areas?: AreaMaskImages };

export const openImage = (data: Buffer) => sharp(data, { limitInputPixels: MAX_PIXELS, failOn: "error" });

export async function imageSizeOf(data: Buffer): Promise<CropSize> {
  try {
    const meta = await openImage(data).metadata();
    if (!meta.width || !meta.height) throw new EditImageError("Нет размера");
    return (meta.orientation ?? 1) >= 5 ? { width: meta.height, height: meta.width } : { width: meta.width, height: meta.height };
  } catch (error) {
    throw error instanceof EditImageError ? error : new EditImageError("Файл не читается как картинка");
  }
}

let recipeTurn: Promise<unknown> = Promise.resolve();
const kept: { source?: SharedArrayBuffer; frame?: SharedArrayBuffer } = {};
let keepTimer: ReturnType<typeof setTimeout> | null = null;

function keptBuffer(role: keyof typeof kept, bytes: number): SharedArrayBuffer {
  if (keepTimer) clearTimeout(keepTimer);
  keepTimer = setTimeout(() => { delete kept.source; delete kept.frame; }, KEEP_MS);
  keepTimer.unref();
  const have = kept[role];
  if (have && have.byteLength >= bytes) return have;
  delete kept[role];
  return (kept[role] = new SharedArrayBuffer(bytes));
}

function inRecipeTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = recipeTurn.then(work, work);
  recipeTurn = run.catch(() => undefined);
  return run;
}

async function decodeRaw(pipeline: Sharp): Promise<{ raw: Buffer; width: number; height: number; channels: 3 | 4 }> {
  let raw: Buffer;
  let info: OutputInfo;
  try {
    ({ data: raw, info } = await pipeline.toColourspace("srgb").raw({ depth: "uchar" }).toBuffer({ resolveWithObject: true }));
  } catch {
    throw new EditImageError("Файл не читается как картинка");
  }
  if (info.channels !== 3 && info.channels !== 4) throw new EditImageError("Неожиданные каналы");
  return { raw, width: info.width, height: info.height, channels: info.channels };
}

export async function editImageFile(data: Buffer, edit: ImageEdit): Promise<EditedImage> {
  const size = await imageSizeOf(data);
  const { frame } = edit;
  const normal = edit.recipe ? normalizeRecipe(edit.recipe) : null;
  const pixelRecipe = normal ? pixelRecipeOf(normal) : null;
  const recipe = pixelRecipe && !isNeutralRecipe(pixelRecipe) ? pixelRecipe : null;
  const color = !recipe && edit.color && !isNeutralColor(edit.color) ? normalizeColor(edit.color) : null;
  if (frame) {
    const fits = [frame.left, frame.top, frame.width, frame.height].every(Number.isInteger)
      && frame.left >= 0 && frame.top >= 0 && frame.width > 0 && frame.height > 0
      && frame.left + frame.width <= size.width && frame.top + frame.height <= size.height;
    if (!fits) throw new EditImageError("Кадр выходит за картинку");
  }
  let format: "png" | "jpeg";
  try {
    format = (await openImage(data).metadata()).format === "jpeg" ? "jpeg" : "png";
  } catch {
    throw new EditImageError("Файл не читается как картинка");
  }
  const notes = normal?.annotations;
  const encode = async (pipeline: Sharp): Promise<EditedImage> => {
    const overlay = annotationOverlay(notes, size, frame ?? { left: 0, top: 0, ...size });
    const out = overlay.length ? pipeline.composite(overlay) : pipeline;
    const { data: file, info } = await (format === "jpeg" ? out.jpeg({ quality: 95, chromaSubsampling: "4:4:4", optimiseCoding: false }) : out.png())
      .toBuffer({ resolveWithObject: true });
    return { data: file, width: info.width, height: info.height, format };
  };
  const maybeQueued = (work: () => Promise<EditedImage>) => (notes ? inRecipeTurn(work) : work());
  let pipeline: Sharp;
  try {
    pipeline = openImage(data).rotate();
  } catch {
    throw new EditImageError("Файл не читается как картинка");
  }
  if (recipe) {
    return inRecipeTurn(async () => {
      const { raw, width, height, channels } = await decodeRaw(pipeline);
      const buf = keptBuffer("source", raw.length);
      new Uint8Array(buf, 0, raw.length).set(raw);
      const region = frame ?? { width, height };
      const out = await renderRecipe(
        { buffer: buf, width, height, channels },
        recipe, frame, edit.areas ?? {}, keptBuffer("frame", region.width * region.height * channels),
      );
      return encode(sharp(Buffer.from(out.buffer, 0, out.width * out.height * out.channels), { raw: { width: out.width, height: out.height, channels: out.channels } }));
    });
  }
  if (frame) pipeline = pipeline.extract(frame);
  if (!color) {
    return maybeQueued(async () => {
      try {
        return await encode(pipeline.keepIccProfile());
      } catch (error) {
        if (error instanceof EditImageError) throw error;
        const check = frame ? openImage(data).rotate().extract(frame) : openImage(data).rotate();
        await decodeRaw(check);
        throw error;
      }
    });
  }
  return maybeQueued(async () => {
    const { raw, width, height, channels } = await decodeRaw(pipeline);
    applyColor({ data: raw, width, height, channels }, color, { unit: Math.max(width, height) });
    return encode(sharp(raw, { raw: { width, height, channels } }));
  });
}

export async function colorSummaryOf(data: Buffer): Promise<{ stats: ColorStats; auto: ColorSettings }> {
  try {
    const { data: raw, info } = await openImage(data)
      .rotate().resize({ width: SUMMARY_SIDE, height: SUMMARY_SIDE, fit: "inside", withoutEnlargement: true })
      .toColourspace("srgb").raw({ depth: "uchar" }).toBuffer({ resolveWithObject: true });
    const pixels: ColorPixels = { data: raw, width: info.width, height: info.height, channels: info.channels === 4 ? 4 : 3 };
    return { stats: colorStats(pixels), auto: autoColor(pixels) };
  } catch {
    throw new EditImageError("Файл не читается как картинка");
  }
}
