import { createCharacterSheetRequestSchema, type CreateCharacterSheetResponse } from "@shared/api/character-sheets";
import * as access from "../access/index.ts";
import { isUniqueViolation } from "../db/violations.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { requestHashOf } from "../generation/launch.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { ownReferences } from "../references/index.ts";
import { FaceDetectorUnavailableError } from "./layout.ts";
import { buildCharacterSheet, characterSheetByClientId } from "./sheets.ts";

// HTTP карты персонажа: клиент собирает её сам из своих фото («+» → «Создать карту персонажа»).
// Сборка тяжёлая (поиск лиц и склейка), поэтому у одного человека идёт одна за раз.

const building = new Map<string, string | null>();
const EARLIER_DELETED_MESSAGE = "Прежняя карта была удалена. Попробуйте создать заново";

async function repeatedSheet(deps: AppDeps, userId: string, clientId: string, requestHash: string): Promise<CreateCharacterSheetResponse | null> {
  const existing = await characterSheetByClientId(deps, userId, clientId);
  if (!existing) return null;
  if (existing.requestHash && existing.requestHash !== requestHash) {
    throw new HttpError(409, "idempotency_conflict", "Этот ключ повтора уже занят запуском с другими параметрами. Для нового запуска нужен новый ключ");
  }
  if (!existing.resultId || existing.resultDeletedAt !== null || !existing.referenceId || existing.referenceRemovedAt !== null) {
    throw new HttpError(404, "earlier_deleted", EARLIER_DELETED_MESSAGE);
  }
  const reference = (await ownReferences(deps, userId, [existing.referenceId])).get(existing.referenceId)?.reference;
  if (!reference) throw new HttpError(404, "earlier_deleted", EARLIER_DELETED_MESSAGE);
  return { reference, resultId: existing.resultId, bodyFaceFound: existing.bodyFaceFound };
}

export async function createCharacterSheetForUser(
  deps: AppDeps,
  userId: string,
  rawBody: unknown,
): Promise<{ created: boolean; response: CreateCharacterSheetResponse }> {
  const parsed = createCharacterSheetRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const messages = new Set(
      parsed.error.issues.map((issue) =>
        issue.path[0] === "name"
          ? "Назовите карту: имя до 60 символов"
          : issue.path[0] === "clientId"
            ? "Неверный ключ повтора"
            : "Выберите от 1 до 4 фото лиц и одно фото в рост",
      ),
    );
    throw invalid([...messages].map((message) => ({ path: "", message })));
  }
  const { clientId, ...input } = parsed.data;
  const requestHash = clientId ? requestHashOf(input) : null;
  if (clientId && requestHash) {
    const before = await repeatedSheet(deps, userId, clientId, requestHash);
    if (before) return { created: false, response: before };
  }
  if (building.has(userId)) {
    if (clientId && building.get(userId) === clientId) {
      throw new HttpError(409, "in_progress", "Карта ещё собирается, подождите пару секунд");
    }
    throw new HttpError(429, "rate_limited", "Предыдущая карта ещё собирается. Дождитесь её");
  }
  building.set(userId, clientId ?? null);
  try {
    const output = await buildCharacterSheet(deps, userId, input, {
      requireFaces: true,
      photoNames: (id, role) => (role === "body" ? "фото в рост" : `фото ${input.faceReferenceIds.indexOf(id) + 1}`),
      ...(clientId && requestHash ? { origin: { clientId, requestHash } } : {}),
    });
    if (output.status === "error") {
      if (output.code === "not_found") throw new HttpError(404, "not_found", output.message);
      throw new HttpError(422, output.code, output.message, output.code === "no_face" ? { referenceIds: output.referenceIds } : {});
    }
    const reference = (await ownReferences(deps, userId, [output.referenceId])).get(output.referenceId)?.reference;
    if (!reference) throw new Error("Карта собрана, но её референс не найден");
    return {
      created: true,
      response: { reference, resultId: output.resultId, bodyFaceFound: output.faceFound.at(-1) ?? false },
    };
  } catch (error) {
    if (error instanceof FaceDetectorUnavailableError) {
      throw new HttpError(503, "unavailable", "Сервис обработки временно недоступен, попробуйте позже");
    }
    if (clientId && requestHash && !(error instanceof HttpError) && isUniqueViolation(error)) {
      const raced = await repeatedSheet(deps, userId, clientId, requestHash);
      if (raced) return { created: false, response: raced };
    }
    throw error;
  } finally {
    building.delete(userId);
  }
}

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/character-sheets", access.requireUser(deps), async (c) => {
    const outcome = await createCharacterSheetForUser(deps, c.var.user.id, await c.req.json().catch(() => ({})));
    return c.json(outcome.response, outcome.created ? 201 : 200);
  });
};
