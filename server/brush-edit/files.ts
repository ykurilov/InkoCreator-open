// Файлы «Править кистью»: маска от экрана, входы модели, склейка результата.
import sharp, { type Sharp } from "sharp";
import { REFERENCE_LIMITS } from "@shared/limits";
import type { Annotation } from "@shared/photo-edit/annotations";
import { annotationOverlay } from "../image-edit/annotate.ts";
import { composeEdit, markedCopy, withBoxes, type Rgba } from "./pixels.ts";

const INPUT_MAX_SIDE = 2048;

async function rgbaOf(image: Sharp): Promise<Rgba> {
  const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

const pngOfRgba = (image: Rgba) => sharp(Buffer.from(image.data), { raw: { width: image.width, height: image.height, channels: 4 } });
const dataUri = (mime: string, data: Buffer) => `data:${mime};base64,${data.toString("base64")}`;

async function maskBits(mask: Sharp, width: number, height: number): Promise<Uint8Array> {
  const raw = await mask.flatten({ background: "#000000" }).greyscale().resize(width, height, { fit: "fill" }).raw().toBuffer();
  return Uint8Array.from(raw, (v) => (v >= 128 ? 1 : 0));
}

const bitsToPng = (bits: Uint8Array, width: number, height: number) =>
  sharp(Buffer.from(Uint8Array.from(bits, (v) => v * 255)), { raw: { width, height, channels: 1 } }).png({ compressionLevel: 9 }).toBuffer();

export const normalizeMask = (png: Buffer, width: number, height: number) => editAreaOf(png, width, height, undefined);

export async function editAreaOf(png: Buffer, width: number, height: number, notes: readonly Annotation[] | undefined): Promise<Buffer | null> {
  const painted = await maskBits(sharp(png, { limitInputPixels: REFERENCE_LIMITS.maxReferencePixels }), width, height);
  const bits = withBoxes(painted, width, height, notes?.flatMap((note) => (note.kind === "rect" ? [note] : [])) ?? []);
  if (!bits.some((v) => v === 1)) {
    if (!notes?.length) return null;
    bits.fill(1);
  }
  return bitsToPng(bits, width, height);
}

export const wholeAreaOf = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: "#ffffff" } }).greyscale().png({ compressionLevel: 9 }).toBuffer();

export type EditFrame = { width: number; height: number; left: number; top: number };

export function editFrameOf(source: { width: number; height: number }, aspect: string): EditFrame {
  const [w, h] = aspect.split(":").map(Number) as [number, number];
  const ratio = w > 0 && h > 0 ? w / h : source.width / source.height;
  const width = Math.max(source.width, Math.round(source.height * ratio));
  const height = Math.max(source.height, Math.round(source.width / ratio));
  return { width, height, left: Math.floor((width - source.width) / 2), top: Math.floor((height - source.height) / 2) };
}

export async function sourceFrameOf(modelOutput: Buffer, source: { width: number; height: number }): Promise<Buffer> {
  const meta = await sharp(modelOutput).metadata();
  const outWidth = meta.width ?? 0, outHeight = meta.height ?? 0;
  if (!outWidth || !outHeight) return modelOutput;
  const ratio = source.width / source.height;
  const width = Math.min(outWidth, Math.round(outHeight * ratio));
  const height = Math.min(outHeight, Math.round(outWidth / ratio));
  if (outWidth - width <= 1 && outHeight - height <= 1) return modelOutput;
  return sharp(modelOutput).extract({ left: Math.floor((outWidth - width) / 2), top: Math.floor((outHeight - height) / 2), width, height }).png().toBuffer();
}

const framed = (image: Sharp, size: { width: number; height: number }, frame: EditFrame) =>
  image.extend({ left: frame.left, top: frame.top, right: frame.width - size.width - frame.left, bottom: frame.height - size.height - frame.top, extendWith: "copy" });

export async function editInputsOf(
  original: Buffer,
  mask: Buffer,
  notes?: readonly Annotation[],
  options: { notesOnly?: boolean; whole?: boolean; aspect?: string } = {},
): Promise<{ references: string[] }> {
  const source = await rgbaOf(sharp(original).resize(INPUT_MAX_SIDE, INPUT_MAX_SIDE, { fit: "inside", withoutEnlargement: true }));
  const size = { width: source.width, height: source.height };
  const frame = editFrameOf(size, options.aspect ?? `${size.width}:${size.height}`);
  const webp = async (image: Sharp) => {
    const png = await image.png().toBuffer();
    const out = frame.width === size.width && frame.height === size.height
      ? sharp(png)
      : framed(pngOfRgba(source), size, frame).composite([{ input: png, left: frame.left, top: frame.top }]);
    return dataUri("image/webp", await out.webp({ quality: 92 }).toBuffer());
  };
  const reference = () => webp(pngOfRgba(source));
  if (options.whole && !notes?.length) return { references: [await reference()] };
  const bits = await maskBits(sharp(mask), source.width, source.height);
  const whole = !!notes?.length && bits.every((v) => v === 1);
  const drawn = annotationOverlay(notes, size, { left: 0, top: 0, ...size });
  const tinted = pngOfRgba(whole ? source : markedCopy(source, bits));
  const marked = await webp(drawn.length ? sharp(await tinted.composite(drawn).png().toBuffer()) : tinted);
  return { references: options.notesOnly && notes?.length ? [marked] : [await reference(), marked] };
}

export async function composeEditFile(modelOutput: Buffer, original: Buffer, mask: Buffer, options: { grow?: boolean } = {}): Promise<Buffer> {
  const [meta, base] = await Promise.all([sharp(original).metadata(), rgbaOf(sharp(original))]);
  const model = await rgbaOf(sharp(await sourceFrameOf(modelOutput, base)).resize(base.width, base.height, { fit: "fill" }));
  const bits = await maskBits(sharp(mask), base.width, base.height);
  const composed = pngOfRgba(composeEdit(base, model, bits, options));
  return (meta.hasAlpha ? composed : composed.removeAlpha()).png().toBuffer();
}
