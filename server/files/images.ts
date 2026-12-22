import sharp from "sharp";
import { rgbaToThumbHash } from "thumbhash";
import { MIDDLE_BOX, PREVIEW_MAX, THUMB_MAX } from "@shared/image-sizes";

export { MIDDLE_BOX, PREVIEW_MAX, THUMB_MAX };
export type OriginalFormat = "png" | "webp" | "jpeg" | "svg" | "gif";
export type ProcessedImage = { original: Buffer; originalFormat: OriginalFormat; preview: Buffer; middle: Buffer; thumb: Buffer; thumbhash: string; width: number; height: number };

const MIDDLE_QUALITY = 82;
const IMAGE_MAX_INPUT_PIXELS = 100_000_000;
const KEPT_AS_IS = new Set<string>(["png", "webp", "jpeg", "svg", "gif"]);
const openSharp = (input: Buffer, animated = false) =>
  sharp(input, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS, ...(animated ? { animated: true } : {}) });
const shrink = (input: Buffer, box: { width: number; height: number }, quality: number, animated: boolean) =>
  (animated ? openSharp(input, true) : openSharp(input).rotate()).resize({ ...box, fit: "inside", withoutEnlargement: true }).webp({ quality }).toBuffer();

async function thumbhashOf(input: Buffer, animated: boolean): Promise<string> {
  const pipeline = animated ? openSharp(input) : openSharp(input).rotate();
  const { data, info } = await pipeline.resize({ width: 100, height: 100, fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return Buffer.from(rgbaToThumbHash(info.width, info.height, data)).toString("base64");
}

export async function processImage(input: Buffer): Promise<ProcessedImage> {
  const meta = await openSharp(input).metadata();
  if (!meta.width || !meta.height) throw new Error("не картинка");
  const animated = (meta.pages ?? 1) > 1;
  const keep = meta.format !== undefined && KEPT_AS_IS.has(meta.format);
  const needsOrientationFix = !animated && meta.format !== "svg" && meta.format !== "gif" && (meta.orientation ?? 1) >= 2;

  let original: Buffer;
  let originalFormat: OriginalFormat;
  let width = meta.width;
  let height = meta.height;

  if (!keep) {
    const out = await openSharp(input).rotate().png().toBuffer({ resolveWithObject: true });
    original = out.data;
    originalFormat = "png";
    width = out.info.width;
    height = out.info.height;
  } else if (needsOrientationFix) {
    const rotated = openSharp(input).rotate();
    const formatted = meta.format === "jpeg" ? rotated.jpeg({ quality: 95 }) : meta.format === "webp" ? rotated.webp({ quality: 95 }) : rotated.png();
    const out = await formatted.toBuffer({ resolveWithObject: true });
    original = out.data;
    originalFormat = meta.format as OriginalFormat;
    width = out.info.width;
    height = out.info.height;
  } else {
    original = input;
    originalFormat = meta.format as OriginalFormat;
  }

  const [preview, middle, thumb, thumbhash] = await Promise.all([
    shrink(input, { width: PREVIEW_MAX, height: PREVIEW_MAX }, 86, animated),
    shrink(input, MIDDLE_BOX, MIDDLE_QUALITY, animated),
    shrink(input, { width: THUMB_MAX, height: THUMB_MAX }, 80, animated),
    thumbhashOf(input, animated),
  ]);
  return { original, originalFormat, preview, middle, thumb, thumbhash, width, height };
}

export async function middleFromPreview(preview: Buffer): Promise<Buffer> {
  const animated = ((await openSharp(preview).metadata()).pages ?? 1) > 1;
  return openSharp(preview, animated).resize({ ...MIDDLE_BOX, fit: "inside", withoutEnlargement: true }).webp({ quality: MIDDLE_QUALITY }).toBuffer();
}
