import type { CropFrame } from "@shared/crop";
import { canvasToJpegUrl, loadImage, makeCanvas } from "./editor-shared";

export const SAVING_THUMB_WAIT_MS = 400;

export async function cropThumb(url: string, frame: CropFrame, size: { width: number; height: number }): Promise<string | null> {
  try {
    const image = await loadImage(url);
    const scale = image.naturalWidth / size.width;
    const { canvas, ctx } = makeCanvas(Math.max(1, Math.round(frame.width * scale)), Math.max(1, Math.round(frame.height * scale)));
    ctx!.drawImage(image, frame.left * scale, frame.top * scale, frame.width * scale, frame.height * scale, 0, 0, canvas.width, canvas.height);
    return canvasToJpegUrl(canvas);
  } finally {
    releaseThumb(url);
  }
}

export const thumbWithin = (thumb: Promise<string | null>, ms: number) =>
  Promise.race([thumb, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

export function releaseThumb(url: string | null): void {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}
