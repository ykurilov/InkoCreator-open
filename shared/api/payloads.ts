import type { ApiError } from "./common.ts";
import type { FeedItem, FeedTab } from "./feed.ts";
import type { Reference } from "./references.ts";

// Лёгкие проверки ответов сервера для браузера. Без zod: он весит ≈15 КБ сжатого кода в первом куске, а браузеру
// нужно лишь убедиться, что пришло ожидаемое. Сервер проверяет входящие данные полными схемами из соседних файлов.

export const FEED_TABS = ["all", "images", "videos", "favorites"] as const;
export const VIDEO_EXPIRED_MESSAGE = "Видеофайл удалён после срока хранения";

type Shape = Record<string, unknown>;
const isShape = (value: unknown): value is Shape => typeof value === "object" && value !== null && !Array.isArray(value);
const isInt = (value: unknown) => Number.isInteger(value);
const isStringOrNull = (value: unknown) => value === null || typeof value === "string";
const isBooleanOrNull = (value: unknown) => value === null || typeof value === "boolean";
const isIntOrNull = (value: unknown) => value === null || Number.isInteger(value);

export const isFeedTab = (value: unknown): value is FeedTab => FEED_TABS.includes(value as FeedTab);

/** Ошибка или null. */
export function readApiError(value: unknown): ApiError | null {
  if (!isShape(value) || typeof value.error !== "string" || typeof value.message !== "string") return null;
  if (value.issues !== undefined) {
    const issues = value.issues;
    const valid = Array.isArray(issues) && issues.every((i) => isShape(i) && typeof i.path === "string" && typeof i.message === "string");
    if (!valid) return null;
  }
  return value as ApiError;
}

export function isFeedItem(value: unknown): value is FeedItem {
  if (!isShape(value)) return false;
  const failure = value.failure;
  const kindFieldsValid =
    value.kind === "image" ||
    (value.kind === "video" &&
      isIntOrNull(value.durationMs) &&
      isBooleanOrNull(value.hasAudio) &&
      isStringOrNull(value.clipUrl) &&
      isStringOrNull(value.videoUrl) &&
      typeof value.lastFrameReady === "boolean" &&
      (value.fileExpired === undefined || typeof value.fileExpired === "boolean") &&
      (value.videoExpiresAt === undefined || isStringOrNull(value.videoExpiresAt)));
  return (
    kindFieldsValid &&
    typeof value.id === "string" &&
    typeof value.generationId === "string" &&
    (value.status === "pending" || value.status === "ready" || value.status === "failed") &&
    isInt(value.width) &&
    isInt(value.height) &&
    isStringOrNull(value.thumbhash) &&
    isStringOrNull(value.thumbUrl) &&
    isStringOrNull(value.previewUrl) &&
    (value.middleUrl === undefined || typeof value.middleUrl === "string") &&
    typeof value.isFavorite === "boolean" &&
    typeof value.modelId === "string" &&
    typeof value.prompt === "string" &&
    (failure === null || (isShape(failure) && typeof failure.code === "string" && typeof failure.message === "string")) &&
    typeof value.createdAt === "string"
  );
}

export function isReference(value: unknown): value is Reference {
  return (
    isShape(value) &&
    typeof value.id === "string" &&
    (value.kind === "image" || value.kind === "video" || value.kind === "audio") &&
    isStringOrNull(value.thumbUrl) &&
    isInt(value.width) &&
    isInt(value.height) &&
    isIntOrNull(value.durationMs) &&
    isIntOrNull(value.bytes) &&
    (value.source === "upload" || value.source === "result" || value.source === "video_frame")
  );
}
