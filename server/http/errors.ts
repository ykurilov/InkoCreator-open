import type { Context } from "hono";
import { ZodError } from "zod";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { joinReasons, type ErrorCode } from "@shared/api/common";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";
import { isClientGone, logError } from "../error-log/index.ts";

// Ответ об ошибке: {"error": "<code>", "message": "<текст для пользователя>", ...extra}.

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Функция модуля, которую ещё не реализовал его срез. */
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what}: not implemented`);
  }
}

export const unauthenticated = () => new HttpError(401, "unauthenticated", "Нужно войти");
export const forbidden = (message = "Недостаточно прав") => new HttpError(403, "forbidden", message);
/** И для несуществующего, и для чужого: чужое неотличимо от несуществующего (FR-002). */
export const notFound = () => new HttpError(404, "not_found", "Не найдено");
/** Видеофайл удалён после срока хранения (410). */
export const videoExpired = () => new HttpError(410, "video_expired", VIDEO_EXPIRED_MESSAGE);
/** В message — сами причины: их показывают человеку загрузки, просмотр и все, кто не читает issues. */
export const invalid = (issues: { path: string; message: string }[]) =>
  new HttpError(422, "invalid", joinReasons(issues.map((issue) => issue.message)) || "Проверьте параметры", { issues });

export function errorResponse(c: Context, error: unknown): Response {
  if (error instanceof HttpError) {
    return c.json({ error: error.code, message: error.message, ...error.extra }, error.status);
  }
  if (error instanceof ZodError) {
    const issues = error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    return c.json({ error: "invalid", message: "Проверьте параметры", issues }, 422);
  }
  if (error instanceof NotImplementedError) {
    return c.json({ error: "not_implemented", message: error.message }, 501);
  }
  // Человек закрыл вкладку посреди ответа — не ошибка, журнал не засоряется.
  if (!isClientGone(error, c.req.raw.signal)) logError("http.unhandled", error);
  return c.json({ error: "internal", message: "Что-то пошло не так. Попробуйте ещё раз" }, 500);
}
