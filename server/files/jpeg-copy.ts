import sharp from "sharp";
import type { Config } from "../config.ts";
import { logError } from "../error-log/index.ts";
import { createLimiter } from "./limiter.ts";
import { storageFor } from "./storage-for.ts";

const JPEG_QUALITY = 90;
const JPEG_COPY_MAX_MP = 70;
export const JPEG_COPY_MAX_PIXELS = JPEG_COPY_MAX_MP * 1_000_000;
const LARGE_PIXELS = 24_000_000;
const STORE_FAILURE_LOG_MS = 10 * 60_000;

export const jpegCopyKey = (originalKey: string) => originalKey.replace(/\/original\/([^/]+)\.[a-z0-9]+$/, "/jpeg/$1.jpg");
export const hasJpegCopy = (originalKey: string, size?: { width: number; height: number }) =>
  originalKey.endsWith(".png") && originalKey.includes("/original/") && (!size || size.width * size.height <= JPEG_COPY_MAX_PIXELS);

const encoding = createLimiter(2);
const encodingLarge = createLimiter(1);
const pending = new Map<string, Promise<Buffer | null>>();

export const toJpeg = (data: Buffer): Promise<Buffer> =>
  sharp(data, { limitInputPixels: JPEG_COPY_MAX_PIXELS }).rotate().flatten({ background: "#ffffff" }).jpeg({ quality: JPEG_QUALITY }).toBuffer();

let lastStoreFailureLog = -Infinity;
let unloggedStoreFailures = 0;
export function noteStoreFailure(key: string, error: unknown, now = Date.now()): void {
  if (now - lastStoreFailureLog < STORE_FAILURE_LOG_MS) { unloggedStoreFailures++; return; }
  logError("files.jpeg_copy_store_failed", error, { module: "files", details: { key, alsoFailedSinceLast: unloggedStoreFailures } });
  lastStoreFailureLog = now;
  unloggedStoreFailures = 0;
}

export function makeJpegCopy(config: Config, originalKey: string, pixels = 0): Promise<Buffer | null> {
  const key = jpegCopyKey(originalKey);
  let job = pending.get(key);
  if (!job) {
    const run = () =>
      encoding(async () => {
        const storage = storageFor(config);
        const original = await storage.get(originalKey);
        if (!original) return null;
        let copy: Buffer;
        try { copy = await toJpeg(original.data); } catch (err) { logError("files.jpeg_copy_failed", err, { module: "files", details: { key: originalKey } }); return null; }
        await storage.put(key, copy, "image/jpeg").catch((err: unknown) => noteStoreFailure(key, err));
        return copy;
      });
    job = (pixels > LARGE_PIXELS ? encodingLarge(run) : run()).finally(() => pending.delete(key));
    pending.set(key, job);
  }
  return job;
}
