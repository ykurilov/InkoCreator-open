// Ограничения на загрузку референсов (браузер и сервер).
const MB = 1024 * 1024;

export const REFERENCE_LIMITS = {
  maxReferenceBytes: 20 * MB,
  maxReferencePixels: 40_000_000,
  maxReferenceSide: 2048,
  minReferenceSide: 128,
  referenceTypes: ["image/jpeg", "image/png", "image/webp", "image/avif"],
} as const;

export const VIDEO_REFERENCE_LIMITS = {
  maxBytes: 100 * MB,
  maxDurationMs: 30_000,
  durationOverrunMs: 500,
  maxSide: 1920,
  types: ["video/mp4", "video/quicktime", "video/webm"],
} as const;

export const AUDIO_REFERENCE_LIMITS = {
  maxBytes: 20 * MB,
  maxDurationMs: 20_000,
  durationOverrunMs: 500,
  types: [
    "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave",
    "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/x-aac", "audio/ogg", "audio/webm",
  ],
  extensions: [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga"],
} as const;

export const AUDIO_FORMATS = "MP3, WAV, M4A, AAC или OGG";

const TYPE_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", avif: "image/avif",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg",
};

export function mediaTypeOf(file: { name: string; type: string }): string {
  const type = file.type.split(";")[0]!.trim().toLowerCase();
  if (type && type !== "application/octet-stream") return type;
  return TYPE_BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? "";
}

export const REFERENCE_TOO_LARGE = `Файл слишком большой: картинка и аудио — до ${REFERENCE_LIMITS.maxReferenceBytes / MB} МБ, видео — до ${VIDEO_REFERENCE_LIMITS.maxBytes / MB} МБ`;

export function referenceTooSmall(size: { width: number; height: number }): string | null {
  const shortSide = Math.min(size.width, size.height);
  return shortSide <= 0 || shortSide >= REFERENCE_LIMITS.minReferenceSide
    ? null
    : `Картинка слишком маленькая: короткая сторона ${shortSide} px, нужно не меньше ${REFERENCE_LIMITS.minReferenceSide} px`;
}

export const VIDEO_TOO_LONG = `Видео длиннее ${VIDEO_REFERENCE_LIMITS.maxDurationMs / 1000} секунд`;
export const videoTooLong = (durationMs: number | null): string | null =>
  durationMs !== null && durationMs > VIDEO_REFERENCE_LIMITS.maxDurationMs + VIDEO_REFERENCE_LIMITS.durationOverrunMs ? VIDEO_TOO_LONG : null;

export const AUDIO_TOO_LONG = `Аудио длиннее ${AUDIO_REFERENCE_LIMITS.maxDurationMs / 1000} секунд`;
export const audioTooLong = (durationMs: number | null): string | null =>
  durationMs !== null && durationMs > AUDIO_REFERENCE_LIMITS.maxDurationMs + AUDIO_REFERENCE_LIMITS.durationOverrunMs ? AUDIO_TOO_LONG : null;
