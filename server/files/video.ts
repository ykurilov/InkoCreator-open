// Обработка и хранение видео и аудио (ffmpeg/ffprobe с белым списком протоколов/форматов).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import sharp, { type ResizeOptions } from "sharp";
import { VIDEO_REFERENCE_LIMITS } from "@shared/limits";
import type { Config } from "../config.ts";
import { processImage } from "./images.ts";
import { createLimiter, type Limiter } from "./limiter.ts";
import { settleFreshWrites } from "./orphans.ts";
import type { FilesReferenced } from "./referenced.ts";
import { storageFor } from "./storage-for.ts";
import { fileKey } from "./storage.ts";

export type StoredVideo = {
  originalKey: string; previewKey: string; middleKey: string; thumbKey: string; clipKey: string; lastFrameKey: string;
  thumbhash: string; bytes: number; mime: string; width: number; height: number; durationMs: number; hasAudio: boolean;
};
export type StoreVideoInput = {
  userId: string; resultId: string; source: string; allowedHost?: RegExp;
  fetchStream?: (url: string, maxBytes: number) => Promise<{ stream: ReadableStream<Uint8Array>; contentType: string | null; contentLength?: number | null }>;
  fetchBuffer?: (url: string, maxBytes: number) => Promise<{ bytes: Buffer; contentType: string | null }>;
};
export type StoreVideoDeps = { fetch?: typeof fetch };
export type VideoFileErrorCode = "bad_address" | "download_failed" | "too_large" | "too_long" | "not_a_video" | "not_audio" | "processing_failed";
export class VideoFileError extends Error {
  constructor(readonly code: VideoFileErrorCode, message: string) { super(message); this.name = "VideoFileError"; }
}
export type StoredReferenceVideo = { fileKey: string; thumbKey: string; width: number; height: number; durationMs: number; bytes: number };
export type StoredReferenceAudio = { fileKey: string; durationMs: number; bytes: number };
export type VideoFrame = { atMs: number; data: Buffer; mime: "image/webp" };
export type FrameSize = "close" | "small";

const RUNWARE_HOST = /(^|\.)runware\.ai$/, DOWNLOAD_TIMEOUT_MS = 10 * 60_000, FFMPEG_TIMEOUT_MS = 5 * 60_000, CLIP_WIDTH = 480, STDERR_TAIL_BYTES = 2000;
export const VIDEO_WORK_STALE_MS = 6 * 60 * 60_000;
const LOCAL_MEDIA_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,mp3,wav,aac,ogg"];
const FRAME_RESIZE: Record<FrameSize, ResizeOptions> = { close: { width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }, small: { width: 480, withoutEnlargement: true } };
const framesCache = new Map<string, Promise<VideoFrame[]>>(), limiters = new Map<number, Limiter>();

const workRoot = (config: Config) => path.join(config.files.dir, ".tmp");
const limiterFor = (limit: number) => limiters.get(limit) ?? (limiters.set(limit, createLimiter(limit)), limiters.get(limit)!);

function withWorkDir<T>(config: Config, run: (workDir: string) => Promise<T>): Promise<T> {
  return limiterFor(config.videoProcessingConcurrency)(async () => {
    const workDir = path.join(workRoot(config), randomUUID());
    try { await mkdir(workDir, { recursive: true }); return await run(workDir); }
    finally { await rm(workDir, { recursive: true, force: true }); }
  });
}

export async function clearVideoWorkFolder(config: Config, now = Date.now()): Promise<void> {
  const root = workRoot(config);
  const entries = await readdir(root).catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return []; throw err; });
  for (const name of entries) {
    const entry = path.join(root, name), info = await stat(entry).catch(() => null);
    if (info && now - info.mtimeMs > VIDEO_WORK_STALE_MS) await rm(entry, { recursive: true, force: true });
  }
}

export function storeVideoFiles(config: Config, input: StoreVideoInput, deps: StoreVideoDeps = {}): Promise<StoredVideo> {
  return withWorkDir(config, async (workDir) => {
    const attemptId = randomUUID();
    const keys = {
      originalKey: fileKey(input.userId, "video", attemptId, "mp4"), clipKey: fileKey(input.userId, "clip", attemptId, "mp4"),
      lastFrameKey: fileKey(input.userId, "frame", attemptId, "png"), previewKey: fileKey(input.userId, "preview", attemptId, "webp"),
      middleKey: fileKey(input.userId, "middle", attemptId, "webp"), thumbKey: fileKey(input.userId, "thumb", attemptId, "webp"),
    };
    const storage = storageFor(config), sourceFile = path.join(workDir, "source");
    await download(input.source, sourceFile, config.videoMaxBytes, deps.fetch ?? fetch, input.allowedHost ?? RUNWARE_HOST, input);
    const probed = await probeVideo(sourceFile);

    const originalFile = path.join(workDir, "original.mp4"), clipFile = path.join(workDir, "clip.mp4");
    const firstFrameFile = path.join(workDir, "first.png"), lastFrameFile = path.join(workDir, "last.png");
    await ffmpeg(["-i", sourceFile, "-c", "copy", "-movflags", "+faststart", originalFile]);
    await ffmpeg(["-i", sourceFile, "-an", "-vf", `scale='min(${CLIP_WIDTH},iw)':-2`, "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", clipFile]);
    await ffmpeg(["-i", sourceFile, "-an", "-frames:v", "1", firstFrameFile]);
    await ffmpeg(["-sseof", "-1", "-i", sourceFile, "-an", "-update", "1", lastFrameFile]);
    if (!(await access(lastFrameFile).then(() => true, () => false))) await ffmpeg(["-i", sourceFile, "-an", "-update", "1", lastFrameFile]);

    const image = await processImage(await readFile(firstFrameFile)), bytes = (await stat(originalFile)).size;
    await settleFreshWrites(config, Object.values(keys), [
      storage.putFile(keys.originalKey, originalFile, "video/mp4"), storage.putFile(keys.clipKey, clipFile, "video/mp4"),
      storage.putFile(keys.lastFrameKey, lastFrameFile, "image/png"), storage.put(keys.previewKey, image.preview, "image/webp"),
      storage.put(keys.middleKey, image.middle, "image/webp"), storage.put(keys.thumbKey, image.thumb, "image/webp"),
    ], "files/video");
    return { ...keys, thumbhash: image.thumbhash, bytes, mime: "video/mp4", width: probed.width, height: probed.height, durationMs: probed.durationMs, hasAudio: probed.hasAudio };
  });
}

export function storeReferenceVideo(
  config: Config, input: { userId: string; referenceId: string; data: Buffer; maxDurationMs: number; maxSide: number; referenced?: FilesReferenced },
): Promise<StoredReferenceVideo> {
  return withWorkDir(config, async (workDir) => {
    const keys = { fileKey: fileKey(input.userId, "reference", input.referenceId, "mp4"), thumbKey: fileKey(input.userId, "thumb", input.referenceId, "webp") };
    const sourceFile = path.join(workDir, "source"), outputFile = path.join(workDir, "reference.mp4"), firstFrameFile = path.join(workDir, "first.png");
    await writeFile(sourceFile, input.data);
    const source = await probeVideo(sourceFile);
    if (source.durationMs > input.maxDurationMs + VIDEO_REFERENCE_LIMITS.durationOverrunMs) throw new VideoFileError("too_long", "видео длиннее предела");
    const filters = [`scale='min(${input.maxSide},iw)':'min(${input.maxSide},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`, ...(source.fps < 24 ? ["fps=24"] : source.fps > 60 ? ["fps=60"] : [])];
    await ffmpeg(["-i", sourceFile, "-map", "0:v:0", "-map", "0:a:0?", "-t", String(input.maxDurationMs / 1000), "-vf", filters.join(","), "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "8M", "-bufsize", "16M", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", outputFile]);
    await ffmpeg(["-i", outputFile, "-an", "-frames:v", "1", firstFrameFile]);
    const [output, image, info] = await Promise.all([probeVideo(outputFile), processImage(await readFile(firstFrameFile)), stat(outputFile)]);
    const storage = storageFor(config);
    await settleFreshWrites(config, Object.values(keys), [storage.putFile(keys.fileKey, outputFile, "video/mp4"), storage.put(keys.thumbKey, image.thumb, "image/webp")], "files/video", input.referenced);
    return { ...keys, width: output.width, height: output.height, durationMs: output.durationMs, bytes: info.size };
  });
}

export function storeReferenceAudio(
  config: Config, input: { userId: string; referenceId: string; data: Buffer; maxDurationMs: number; overrunMs: number; referenced?: FilesReferenced },
): Promise<StoredReferenceAudio> {
  return withWorkDir(config, async (workDir) => {
    const key = fileKey(input.userId, "reference", input.referenceId, "mp3"), sourceFile = path.join(workDir, "source"), outputFile = path.join(workDir, "reference.mp3");
    await writeFile(sourceFile, input.data);
    if ((await probeAudio(sourceFile)) > input.maxDurationMs + input.overrunMs) throw new VideoFileError("too_long", "звук длиннее предела");
    await ffmpeg(["-i", sourceFile, "-map", "0:a:0", "-vn", "-t", String(input.maxDurationMs / 1000), "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", outputFile]);
    const [durationMs, info] = await Promise.all([probeAudio(outputFile), stat(outputFile)]);
    await settleFreshWrites(config, [key], [storageFor(config).putFile(key, outputFile, "audio/mpeg")], "files/audio", input.referenced);
    return { fileKey: key, durationMs, bytes: info.size };
  });
}

export function videoFrames(config: Config, key: string, size: FrameSize = "small"): Promise<VideoFrame[]> {
  const cacheKey = `${size}:${key}`, cached = framesCache.get(cacheKey);
  if (cached) return cached;
  const frames = (async (): Promise<VideoFrame[]> => {
    const file = await storageFor(config).get(key);
    if (!file) throw new VideoFileError("not_a_video", "кадры видео: файла нет");
    return withWorkDir(config, async (workDir) => {
      const sourceFile = path.join(workDir, "source.mp4");
      await writeFile(sourceFile, file.data);
      const durationMs = (await probeVideo(sourceFile)).durationMs, count = Math.min(8, Math.max(4, Math.round(durationMs / 1500))), last = Math.max(0, durationMs - 250);
      const out: VideoFrame[] = [];
      for (let i = 0; i < count; i++) {
        const atMs = Math.round((last * i) / (count - 1)), frameFile = path.join(workDir, `${i}.png`);
        await ffmpeg(["-ss", String(atMs / 1000), "-i", sourceFile, "-an", "-frames:v", "1", frameFile]);
        const data = await readFile(frameFile).catch(() => null);
        if (data) out.push({ atMs, data: await sharp(data).resize(FRAME_RESIZE[size]).webp({ quality: 80 }).toBuffer(), mime: "image/webp" });
      }
      return out;
    });
  })().catch((error) => { framesCache.delete(cacheKey); if (error instanceof VideoFileError) return []; throw error; });
  framesCache.set(cacheKey, frames);
  if (framesCache.size > 16) framesCache.delete(framesCache.keys().next().value!);
  return frames;
}

const tooLarge = () => new VideoFileError("too_large", "скачивание видео: больше предела");
function rethrowDownloadError(error: unknown): never {
  if (error instanceof VideoFileError) throw error;
  const msg = error instanceof Error ? error.message : String(error);
  if (/больше предела/i.test(msg)) throw tooLarge();
  throw new VideoFileError("download_failed", `скачивание видео: ${msg}`);
}

async function download(source: string, destination: string, maxBytes: number, fetchImpl: typeof fetch, allowedHost: RegExp, transport: Pick<StoreVideoInput, "fetchStream" | "fetchBuffer"> = {}): Promise<void> {
  if (source.startsWith("data:")) {
    const payload = source.slice(source.indexOf(",") + 1);
    if (Math.floor((payload.length * 3) / 4) > maxBytes) throw tooLarge();
    await writeFile(destination, Buffer.from(payload, "base64"));
    return;
  }
  let address: URL;
  try { address = new URL(source); } catch { throw new VideoFileError("bad_address", "скачивание видео: адрес не разобрать"); }
  if (address.protocol !== "https:" || address.username || address.password || !allowedHost.test(address.hostname)) {
    throw new VideoFileError("bad_address", `скачивание видео: адрес не с адреса поставщика (${address.host})`);
  }

  let bodyStream: ReadableStream<Uint8Array>;
  if (transport.fetchStream) {
    const opened = await transport.fetchStream(source, maxBytes).catch(rethrowDownloadError);
    if (opened.contentLength != null && opened.contentLength > maxBytes) { await opened.stream.cancel().catch(() => {}); throw tooLarge(); }
    bodyStream = opened.stream;
  } else if (transport.fetchBuffer) {
    const fetched = await transport.fetchBuffer(source, maxBytes).catch(rethrowDownloadError);
    if (fetched.bytes.length > maxBytes) throw tooLarge();
    await writeFile(destination, fetched.bytes);
    return;
  } else {
    const response = await fetchImpl(address, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "error" }).catch(rethrowDownloadError);
    if (!response.ok || !response.body) throw new VideoFileError("download_failed", `скачивание видео: HTTP ${response.status}`);
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) { await response.body.cancel(); throw tooLarge(); }
    bodyStream = response.body as ReadableStream<Uint8Array>;
  }
  let received = 0;
  const limit = new Transform({ transform(chunk: Buffer, _, done) { received += chunk.length; done(received > maxBytes ? tooLarge() : null, chunk); } });
  await pipeline(Readable.fromWeb(bodyStream as NodeWebStream), limit, createWriteStream(destination)).catch(rethrowDownloadError);
}

type ProbeInfo = { streams?: { codec_type?: string; width?: number; height?: number; duration?: string; r_frame_rate?: string; avg_frame_rate?: string }[]; format?: { duration?: string } };

async function probeJson(file: string, code: "not_a_video" | "not_audio", label: string): Promise<ProbeInfo> {
  try { return JSON.parse((await runTool("ffprobe", ["-v", "error", ...LOCAL_MEDIA_INPUT, "-print_format", "json", "-show_streams", "-show_format", file])).stdout) as ProbeInfo; }
  catch (error) { throw new VideoFileError(code, `${label}: ${(error as Error).message}`); }
}

const frameRate = (v: string | undefined) => { const [n, d] = (v ?? "").split("/").map(Number), r = d ? n! / d : n!; return Number.isFinite(r) && r > 0 ? r : null; };
const parseDurationMs = (raw: string | undefined, code: "not_a_video" | "not_audio", label: string) => {
  const s = Number(raw);
  if (!Number.isFinite(s) || s <= 0) throw new VideoFileError(code, `${label}: нет длительности`);
  return Math.round(s * 1000);
};

async function probeVideo(file: string) {
  const info = await probeJson(file, "not_a_video", "не видео");
  const video = info.streams?.find((s) => s.codec_type === "video");
  if (!video?.width || !video.height) throw new VideoFileError("not_a_video", "не видео: нет видеодорожки");
  return {
    width: video.width, height: video.height, durationMs: parseDurationMs(info.format?.duration ?? video.duration, "not_a_video", "не видео"),
    hasAudio: info.streams!.some((s) => s.codec_type === "audio"), fps: frameRate(video.avg_frame_rate) ?? frameRate(video.r_frame_rate) ?? 0,
  };
}

async function probeAudio(file: string): Promise<number> {
  const info = await probeJson(file, "not_audio", "не звук");
  const audio = info.streams?.find((s) => s.codec_type === "audio");
  if (!audio) throw new VideoFileError("not_audio", "не звук: нет звуковой дорожки");
  return parseDurationMs(audio.duration ?? info.format?.duration, "not_audio", "не звук");
}

const ffmpeg = async (args: string[]) => {
  try { await runTool("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args.flatMap((a) => (a === "-i" ? [...LOCAL_MEDIA_INPUT, a] : [a]))]); }
  catch (error) { throw new VideoFileError("processing_failed", `обработка видео: ${(error as Error).message}`); }
};

function runTool(command: string, args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], timeout: FFMPEG_TIMEOUT_MS });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr = (stderr + c).slice(-STDERR_TAIL_BYTES)));
    child.on("error", (err: NodeJS.ErrnoException) => reject(new Error(err.code === "ENOENT" ? `${command} не установлен` : err.message)));
    child.on("close", (code, signal) => (code === 0 ? resolve({ stdout }) : reject(new Error(`${command}: ${signal ?? `код ${code}`}: ${stderr.trim()}`))));
  });
}
