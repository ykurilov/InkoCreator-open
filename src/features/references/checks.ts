import type { PublicModel } from "@shared/catalog-core";
import { AUDIO_FORMATS, AUDIO_REFERENCE_LIMITS, mediaTypeOf, REFERENCE_LIMITS, VIDEO_REFERENCE_LIMITS } from "@shared/limits";
import type { VideoModel } from "@shared/video-types";

export type FileCheck = { ok: true } | { ok: false; code: "too_large" | "unsupported_type" | "video_not_allowed" | "audio_not_allowed"; message: string };
export type FrameCheck = { ok: true } | { ok: false; rule: "min_side" | "ratio" | "too_large"; message: string };
export type ReferenceAccept = { videos: boolean; audioBlock?: string | null };
export type ReferenceLimit = { max: number; excess: number; message: string | null };

export const VIDEO_ONLY_IN_VIDEO_MODE = "Видео в референсы — только в режиме «Видео»";
export const AUDIO_ONLY_IN_VIDEO_MODE = "Аудио — только в режиме «Видео»";
const VIDEO_MODE_FORMATS = `Такой формат не подходит. Картинка — JPEG, PNG, WEBP или AVIF, видео — MP4, MOV или WEBM, аудио — ${AUDIO_FORMATS}`;
const MB = 1024 * 1024;

export const isVideoFile = (file: { name: string; type: string }) => mediaTypeOf(file).startsWith("video/");
export const isAudioFile = (file: { name: string; type: string }) => mediaTypeOf(file).startsWith("audio/");
export function withType(file: File): File {
  const type = mediaTypeOf(file);
  return type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified });
}

const audioBlockOf = (options: ReferenceAccept) => (options.audioBlock === undefined ? AUDIO_ONLY_IN_VIDEO_MODE : options.audioBlock);

export const referenceFileTypes = (options: ReferenceAccept): string =>
  [...REFERENCE_LIMITS.referenceTypes, ...(options.videos ? VIDEO_REFERENCE_LIMITS.types : []), ...(audioBlockOf(options) === null ? [...AUDIO_REFERENCE_LIMITS.types, ...AUDIO_REFERENCE_LIMITS.extensions] : [])].join(",");

export function checkReferenceFile(file: { name: string; type: string; size: number }, options: ReferenceAccept = { videos: false }): FileCheck {
  const type = mediaTypeOf(file);
  if (type.startsWith("video/")) {
    if (!options.videos) return { ok: false, code: "video_not_allowed", message: VIDEO_ONLY_IN_VIDEO_MODE };
    if (!(VIDEO_REFERENCE_LIMITS.types as readonly string[]).includes(type)) return { ok: false, code: "unsupported_type", message: VIDEO_MODE_FORMATS };
    if (file.size > VIDEO_REFERENCE_LIMITS.maxBytes) return { ok: false, code: "too_large", message: `Видео больше ${VIDEO_REFERENCE_LIMITS.maxBytes / MB} МБ` };
    return { ok: true };
  }
  if (type.startsWith("audio/")) {
    const block = audioBlockOf(options);
    if (block !== null) return { ok: false, code: "audio_not_allowed", message: block };
    if (!(AUDIO_REFERENCE_LIMITS.types as readonly string[]).includes(type)) return { ok: false, code: "unsupported_type", message: VIDEO_MODE_FORMATS };
    if (file.size > AUDIO_REFERENCE_LIMITS.maxBytes) return { ok: false, code: "too_large", message: `Аудио больше ${AUDIO_REFERENCE_LIMITS.maxBytes / MB} МБ` };
    return { ok: true };
  }
  if (!(REFERENCE_LIMITS.referenceTypes as readonly string[]).includes(type)) {
    return { ok: false, code: "unsupported_type", message: options.videos ? VIDEO_MODE_FORMATS : "Такой формат не подходит. Нужен JPEG, PNG, WEBP или AVIF" };
  }
  if (file.size > REFERENCE_LIMITS.maxReferenceBytes) return { ok: false, code: "too_large", message: `Файл больше ${REFERENCE_LIMITS.maxReferenceBytes / MB} МБ` };
  return { ok: true };
}

function ratioText(ratio: number): string {
  const fmt = (v: number) => String(Math.round(v * 100) / 100).replace(".", ",");
  return ratio >= 1 ? `${fmt(ratio)}:1` : `1:${fmt(1 / ratio)}`;
}

export function checkFrame(model: Pick<VideoModel, "name" | "limits">, image: { width: number; height: number; bytes?: number }): FrameCheck {
  const limits = model.limits.image;
  const shortSide = Math.min(image.width, image.height);
  const minSide = Math.max(limits.minSide, REFERENCE_LIMITS.minReferenceSide);
  if (shortSide < minSide) return { ok: false, rule: "min_side", message: `Кадр слишком маленький для ${model.name}: короткая сторона ${shortSide} px, нужно не меньше ${minSide} px` };
  const ratio = image.width / image.height;
  const { minRatio, maxRatio } = limits;
  if ((minRatio !== undefined && ratio < minRatio) || (maxRatio !== undefined && ratio > maxRatio)) {
    const range = minRatio !== undefined && maxRatio !== undefined ? `от ${ratioText(minRatio)} до ${ratioText(maxRatio)}`
      : minRatio !== undefined ? `не уже ${ratioText(minRatio)}` : `не шире ${ratioText(maxRatio!)}`;
    return { ok: false, rule: "ratio", message: `Кадр слишком вытянутый для ${model.name}: пропорции должны быть ${range}` };
  }
  const longSide = Math.max(image.width, image.height);
  if (limits.maxSide !== undefined && longSide > limits.maxSide) {
    return { ok: false, rule: "too_large", message: `Кадр слишком большой для ${model.name}: длинная сторона ${longSide} px, можно не больше ${limits.maxSide} px` };
  }
  if (limits.maxBytes !== undefined && image.bytes !== undefined && image.bytes > limits.maxBytes) {
    return { ok: false, rule: "too_large", message: `Файл кадра слишком тяжёлый для ${model.name}: можно не больше ${Math.floor(limits.maxBytes / MB)} МБ` };
  }
  return { ok: true };
}

export function frameSlotProblem(model: Pick<VideoModel, "name" | "limits">, slot: "first" | "last"): string | null {
  if (model.limits.frames === 0) return `У ${model.name} нет кадров`;
  return slot === "last" && model.limits.frames < 2 ? `У ${model.name} нет последнего кадра` : null;
}

export function storedSize(size: { width: number; height: number }): { width: number; height: number } {
  const scale = Math.min(1, REFERENCE_LIMITS.maxReferenceSide / Math.max(size.width, size.height));
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

export function referenceLimit(model: Pick<PublicModel, "name" | "maxReferences">, count: number, format?: string): ReferenceLimit {
  const max = model.maxReferences;
  const excess = Math.max(0, count - max);
  if (excess === 0) return { max, excess, message: null };
  const message = format && max === 0
    ? `${format} рисуется без референсов. Уберите их или выберите формат «Картинка»`
    : max === 0 ? `${model.name} не принимает референсы. Уберите их или выберите другую модель`
      : `${model.name}: не больше ${max} референсов. Уберите лишние: ${excess}`;
  return { max, excess, message };
}
