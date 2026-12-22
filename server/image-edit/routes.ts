// POST /api/image-edits и общий хелпер идемпотентного сохранения правок по clientId.
import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { imageEditRequestSchema, type ImageEditResponse } from "@shared/api/image-edit";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import * as access from "../access/index.ts";
import { results } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { feedItemsByIds, liveFeedItem } from "../feed/index.ts";
import { requestHashOf } from "../generation/launch.ts";
import { HttpError } from "../http/errors.ts";
import { acceptEdit, wakeEditSaves } from "./saving.ts";
import { editByClientId } from "./works.ts";

const EARLIER_DELETED_MESSAGE = "Прежнее сохранение было удалено. Нажмите «Сохранить» ещё раз, чтобы создать новую копию";

const HUMAN_ERRORS = {
  not_found: [404, "Картинка не найдена"],
  not_image: [422, "Эту картинку нельзя править"],
  too_small: [422, "Рамка слишком маленькая"],
  nothing_to_change: [422, "Изменений нет: сохранять нечего"],
  mask_not_found: [404, "Выделение не найдено: выделите заново"],
  too_many_saves: [429, "Слишком много сохранений в очереди. Дождитесь завершения текущих"],
} as const;

export async function editResponseOf(deps: AppDeps, resultId: string, userId?: string): Promise<ImageEditResponse> {
  if (userId) {
    const result = await liveFeedItem(deps, userId, resultId);
    if (!result) throw new HttpError(404, "not_found", HUMAN_ERRORS.not_found[1]);
    return { result };
  }
  const [live] = await deps.db
    .select({ id: results.id })
    .from(results)
    .where(and(eq(results.id, resultId), isNull(results.deletedAt)));
  if (!live) throw new HttpError(404, "not_found", HUMAN_ERRORS.not_found[1]);
  const [result] = await feedItemsByIds(deps, [resultId]);
  if (!result) throw new HttpError(404, "not_found", HUMAN_ERRORS.not_found[1]);
  return { result };
}

export async function repeatedEdit(deps: AppDeps, userId: string, clientId: string, requestHash: string) {
  const existing = await editByClientId(deps, userId, clientId);
  if (!existing) return null;
  if (existing.requestHash && existing.requestHash !== requestHash) {
    throw new HttpError(409, "idempotency_conflict", "Этот ключ повтора уже занят запуском с другими параметрами. Для нового запуска нужен новый ключ", {
      ...(existing.status ? { earlierStatus: existing.status } : {}),
    });
  }
  if (!existing.resultId || existing.deletedAt !== null) {
    throw new HttpError(404, "earlier_deleted", EARLIER_DELETED_MESSAGE);
  }
  try {
    return await editResponseOf(deps, existing.resultId, userId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new HttpError(404, "earlier_deleted", EARLIER_DELETED_MESSAGE);
    }
    throw error;
  }
}

export async function runIdempotentEdit<E extends string>(
  c: Context,
  deps: AppDeps,
  userId: string,
  clientId: string,
  requestHash: string,
  errors: Record<E, readonly [404 | 422 | 429, string]>,
  run: () => Promise<{ status: "ok"; resultId: string } | { status: "duplicate" } | { status: "error"; code: E }>,
  afterOk?: () => void,
) {
  const before = await repeatedEdit(deps, userId, clientId, requestHash);
  if (before) return c.json(before, 200);
  try {
    const done = await run();
    if (done.status === "duplicate") {
      const raced = await repeatedEdit(deps, userId, clientId, requestHash);
      if (raced) return c.json(raced, 200);
      throw new HttpError(409, "conflict", "Сохранение с этим ключом уже существует");
    }
    if (done.status === "error") {
      const [status, message] = errors[done.code];
      const code = status === 404 ? "not_found" : status === 429 ? "rate_limited" : "invalid";
      throw new HttpError(status, code, message);
    }
    afterOk?.();
    return c.json(await editResponseOf(deps, done.resultId, userId), 201);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const raced = await repeatedEdit(deps, userId, clientId, requestHash);
    if (raced) return c.json(raced, 200);
    throw error;
  }
}

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/image-edits", access.requireUser(deps), async (c) => {
    const userId = c.var.user.id;
    const { clientId, ...asked } = imageEditRequestSchema.parse(await c.req.json().catch(() => ({})));
    const requestHash = requestHashOf(asked);
    return runIdempotentEdit(
      c, deps, userId, clientId, requestHash, HUMAN_ERRORS,
      () => acceptEdit(deps, userId, { resultId: asked.sourceResultId }, { frame: asked.frame, color: asked.color, recipe: asked.recipe as EditRecipe | undefined }, { clientId, requestHash }),
      () => wakeEditSaves(deps),
    );
  });
};
