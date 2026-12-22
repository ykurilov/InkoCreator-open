import type { Config } from "../config.ts";
import { processImage } from "./images.ts";
import { settleFreshWrites } from "./orphans.ts";
import type { FilesReferenced } from "./referenced.ts";
import { storageFor } from "./storage-for.ts";
import { fileKey, signFileUrl, urlExpiry } from "./storage.ts";
import { storeVideoFiles, type StoredVideo, type StoreVideoDeps, type StoreVideoInput } from "./video.ts";

export { routes } from "./routes.ts";
export { middleFromPreview, processImage, THUMB_MAX, type ProcessedImage } from "./images.ts";
export { createLimiter } from "./limiter.ts";
export { fileKey, type FileKind, type FileStorage } from "./storage.ts";
export { streamFile } from "./stream.ts";
export { isPhotosReady, toPhotoCopy, type PhotoCopy } from "./photos.ts";
export { hasJpegCopy, jpegCopyKey, makeJpegCopy } from "./jpeg-copy.ts";
export {
  clearVideoWorkFolder, storeReferenceAudio, storeReferenceVideo, VIDEO_WORK_STALE_MS, VideoFileError, videoFrames,
  type FrameSize, type StoredReferenceAudio, type StoredReferenceVideo, type StoredVideo, type StoreVideoDeps, type StoreVideoInput, type VideoFrame,
} from "./video.ts";
export { storageFor };
export { deleteFiles } from "./orphans.ts";

export const saveFile = (config: Config, key: string, data: Buffer, mime: string) => storageFor(config).put(key, data, mime);
export const readFile = (config: Config, key: string) => storageFor(config).get(key);
export const studioFileUrl = (key: string): string => `/files/${key}`;
export const signedUrl = (config: Config, key: string, now: Date = new Date()): string => signFileUrl(config.files.urlSecret, key, urlExpiry(now));
export const storeVideo = (config: Config, input: StoreVideoInput, deps?: StoreVideoDeps): Promise<StoredVideo> => storeVideoFiles(config, input, deps);

export type SavedImage = { originalKey: string; previewKey: string; middleKey: string; thumbKey: string; bytes: number; mime: string; thumbhash: string; width: number; height: number };

const ORIGINAL_EXT = { png: "png", webp: "webp", jpeg: "jpg", svg: "svg", gif: "gif" } as const;
const ORIGINAL_MIME = { png: "image/png", webp: "image/webp", jpeg: "image/jpeg", svg: "image/svg+xml", gif: "image/gif" } as const;

export async function saveResultImage(config: Config, input: { userId: string; resultId: string; data: Buffer; fileId?: string; referenced?: FilesReferenced }): Promise<SavedImage> {
  return storeProcessedImage(config, input.userId, input.fileId ?? input.resultId, await processImage(input.data), input.referenced);
}

export async function storeProcessedImage(
  config: Config,
  userId: string,
  fileId: string,
  image: Awaited<ReturnType<typeof processImage>>,
  referenced?: FilesReferenced,
): Promise<SavedImage> {
  const keys = {
    originalKey: fileKey(userId, "original", fileId, ORIGINAL_EXT[image.originalFormat]),
    previewKey: fileKey(userId, "preview", fileId, "webp"),
    middleKey: fileKey(userId, "middle", fileId, "webp"),
    thumbKey: fileKey(userId, "thumb", fileId, "webp"),
  };
  const storage = storageFor(config);
  await settleFreshWrites(
    config,
    Object.values(keys),
    [
      storage.put(keys.originalKey, image.original, ORIGINAL_MIME[image.originalFormat]),
      storage.put(keys.previewKey, image.preview, "image/webp"),
      storage.put(keys.middleKey, image.middle, "image/webp"),
      storage.put(keys.thumbKey, image.thumb, "image/webp"),
    ],
    "files",
    referenced,
  );
  return { ...keys, bytes: image.original.length, mime: ORIGINAL_MIME[image.originalFormat], thumbhash: image.thumbhash, width: image.width, height: image.height };
}
