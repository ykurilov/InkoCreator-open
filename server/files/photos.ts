import sharp from "sharp";

const PHOTOS_READY = new Set(["image/png", "image/jpeg", "image/gif", "video/mp4"]);
export const SVG_PHOTO_MIN_SIDE = 2048;
export const isPhotosReady = (mime: string) => PHOTOS_READY.has(mime);
export type PhotoCopy = { data: Buffer; mime: string; ext: string };

export async function toPhotoCopy(data: Buffer, mime: string): Promise<PhotoCopy> {
  if (mime === "image/svg+xml") {
    const meta = await sharp(data).metadata();
    const density = 72 * Math.max(1, SVG_PHOTO_MIN_SIDE / Math.max(meta.width ?? SVG_PHOTO_MIN_SIDE, meta.height ?? SVG_PHOTO_MIN_SIDE));
    return { data: await sharp(data, { density }).png().toBuffer(), mime: "image/png", ext: ".png" };
  }
  if (((await sharp(data).metadata()).pages ?? 1) > 1) return { data: await sharp(data, { animated: true }).gif().toBuffer(), mime: "image/gif", ext: ".gif" };
  return { data: await sharp(data).png().toBuffer(), mime: "image/png", ext: ".png" };
}
