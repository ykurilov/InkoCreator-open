// Карта персонажа: сборка из своих фото пользователя и поиск готовых.
import { and, asc, desc, eq, gte, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import {
  CHARACTER_SHEET_LABEL, CHARACTER_SHEET_MODEL_ID,
  type BuildCharacterSheetInput, type BuildCharacterSheetOutput, type CharacterSheetChangeOutput,
  type CharacterSheetPhotos, type CharacterSheetView, type MarkCharacterSheetOutput,
} from "@shared/api/character-sheets";
import { withTransaction } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { likeContains } from "../db/like.ts";
import { characterSheets, generationReferences, generations, references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { feedItemsByIds, purgeCutoff } from "../feed/index.ts";
import { readFile, saveResultImage } from "../files/index.ts";
import { dropUnreferencedFiles } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { composeCharacterSheet, SheetPhotoError, type SheetFraming } from "./layout.ts";

export const SHEETS_SHOWN = 5;
export const SHEETS_FOUND_BY_NAME = 20;

type SheetPhoto = { id: string; label: string };
export type PhotoNames = (id: string, role: "face" | "body") => string;
export type BuildCharacterSheetOptions = {
  photoNames?: PhotoNames;
  requireFaces?: boolean;
  origin?: { clientId: string; requestHash: string };
};

export async function characterSheetByClientId(deps: AppDeps, userId: string, clientId: string) {
  const [row] = await deps.db
    .select({
      generationId: generations.id,
      requestHash: generations.requestHash,
      params: generations.params,
      resultId: results.id,
      resultDeletedAt: results.deletedAt,
      referenceId: characterSheets.referenceId,
      referenceRemovedAt: references.removedAt,
    })
    .from(generations)
    .leftJoin(results, eq(results.generationId, generations.id))
    .leftJoin(references, and(eq(references.resultId, results.id), eq(references.userId, userId)))
    .leftJoin(characterSheets, and(eq(characterSheets.referenceId, references.id), eq(characterSheets.userId, userId)))
    .where(and(eq(generations.userId, userId), eq(generations.clientId, clientId)))
    .orderBy(sql`${characterSheets.createdAt} DESC NULLS LAST`, sql`${characterSheets.referenceId} DESC NULLS LAST`)
    .limit(1);
  if (!row) return null;
  const bodyFaceFound = row.params.kind === "video" ? true : (row.params.bodyFaceFound ?? true);
  return {
    generationId: row.generationId,
    requestHash: row.requestHash,
    resultId: row.resultId,
    resultDeletedAt: row.resultDeletedAt,
    referenceId: row.referenceId,
    referenceRemovedAt: row.referenceRemovedAt,
    bodyFaceFound,
  };
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const joinNames = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} и ${names.at(-1)}`);
const sheetNotFound = (referenceId: string): CharacterSheetChangeOutput => ({
  status: "error", code: "not_found", message: `Карта ${referenceId} не найдена среди карт пользователя`,
});

async function photosOf(deps: AppDeps, userId: string, sheetPhotos: SheetPhoto[]): Promise<Buffer[] | Extract<BuildCharacterSheetOutput, { status: "error" }>> {
  const rows = await deps.db
    .select({ id: references.id, kind: references.kind, source: references.source, fileKey: references.fileKey, originalKey: results.originalKey, lastFrameKey: results.lastFrameKey })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.userId, userId), inArray(references.id, [...new Set(sheetPhotos.map((p) => p.id))]), isNull(references.removedAt), isNull(results.deletedAt)));
  const byId = new Map(rows.map((r) => [r.id, { kind: r.kind, key: r.fileKey ?? (r.source === "video_frame" ? r.lastFrameKey : r.originalKey) }]));
  const photos: Buffer[] = [];
  for (const { id, label } of sheetPhotos) {
    const row = byId.get(id);
    if (row?.kind === "video" || row?.kind === "audio") {
      return { status: "error", code: "not_image", message: `${label} — ${row.kind === "video" ? "видео" : "аудио"}, а нужна фотография` };
    }
    const file = row?.key ? await readFile(deps.config, row.key) : null;
    if (!file) return { status: "error", code: "not_found", message: `${label} не найдено среди ваших картинок` };
    photos.push(file.data);
  }
  return photos;
}

function sheetPhotosOf(input: BuildCharacterSheetInput, names: PhotoNames) {
  const faces: SheetPhoto[] = [];
  for (const id of input.faceReferenceIds) {
    if (!faces.some((face) => face.id === id)) faces.push({ id, label: capitalize(names(id, "face")) });
  }
  return { faces, body: { id: input.bodyReferenceId, label: capitalize(names(input.bodyReferenceId, "body")) } };
}

export async function buildCharacterSheet(
  deps: AppDeps, userId: string, input: BuildCharacterSheetInput, options: BuildCharacterSheetOptions = {},
): Promise<BuildCharacterSheetOutput> {
  const chosen = sheetPhotosOf(input, options.photoNames ?? ((id) => `фото ${id}`));
  const sheetPhotos = [...chosen.faces, chosen.body];
  const ids = sheetPhotos.map((p) => p.id);
  const photos = await photosOf(deps, userId, sheetPhotos);
  if (!Array.isArray(photos)) return photos;
  const faceCount = chosen.faces.length;
  let sheet: Awaited<ReturnType<typeof composeCharacterSheet>>;
  try {
    const faces: SheetFraming["faces"] = [];
    for (const { cell, ...frame } of input.faceFraming ?? []) faces[cell - 1] = frame;
    sheet = await composeCharacterSheet({ faces: photos.slice(0, faceCount), body: photos[faceCount]!, framing: { faces, body: input.bodyFraming } });
  } catch (error) {
    if (!(error instanceof SheetPhotoError)) throw error;
    return { status: "error", code: "not_image", message: `${sheetPhotos[error.index]!.label} не читается как картинка или слишком большое. Выберите другое фото` };
  }
  if (options.requireFaces) {
    const faceless = chosen.faces.filter((_, i) => !sheet.faceFound[i]);
    if (faceless.length > 0) {
      return {
        status: "error", code: "no_face", referenceIds: faceless.map((p) => p.id),
        message: `На ${joinNames(faceless.map((p) => p.label.toLowerCase()))} не найдено лицо. Выберите снимки, где лицо видно крупно`,
      };
    }
  }

  const resultId = newId(), referenceId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data: sheet.data, referenced: referencedIn(deps.db) });
  const now = deps.clock.now();
  await withTransaction(deps.db, async (tx) => {
    const generationId = newId();
    await tx.insert(generations).values({
      id: generationId, providerTaskId: crypto.randomUUID(), provider: "local", userId,
      clientId: options.origin?.clientId ?? crypto.randomUUID(),
      requestHash: options.origin?.requestHash ?? null,
      prompt: CHARACTER_SHEET_LABEL, modelId: CHARACTER_SHEET_MODEL_ID, kind: "image",
      params: {
        kind: "image",
        resolution: `${saved.width}×${saved.height}`,
        aspect: `${saved.width}:${saved.height}`,
        width: saved.width,
        height: saved.height,
        bodyFaceFound: sheet.faceFound.at(-1) ?? false,
      },
      count: 1, pricePerImage: 0, priceTotal: 0, priceVersion: CHARACTER_SHEET_MODEL_ID,
      status: "completed", submittedAt: now, completedAt: now, deadlineAt: now, createdAt: now,
    });
    await tx.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now });
    await tx.insert(generationReferences).values(ids.map((id, position) => ({ generationId, referenceId: id, role: "reference" as const, position })));
    await tx.insert(references).values({ id: referenceId, userId, source: "result", resultId, width: saved.width, height: saved.height, createdAt: now });
    await tx.insert(characterSheets).values({ referenceId, userId, name: input.name ?? null, createdAt: now });
    tx.afterCommit(async () => {
      for (const item of await feedItemsByIds(deps, [resultId])) deps.bus.publish(userId, { type: "result", data: item });
    });
  }).catch(async (error: unknown) => {
    await dropUnreferencedFiles(
      deps.config, [saved.originalKey, saved.previewKey, saved.middleKey, saved.thumbKey],
      async () => (await deps.db.select({ id: results.id }).from(results).where(eq(results.id, resultId))).length > 0,
      "character-sheets",
    );
    throw error;
  });
  return { status: "ok", referenceId, resultId, width: saved.width, height: saved.height, faceFound: sheet.faceFound };
}

export async function findCharacterSheets(deps: AppDeps, userId: string, name?: string): Promise<CharacterSheetView[]> {
  const rows = await deps.db
    .select({
      referenceId: characterSheets.referenceId, name: characterSheets.name, resultId: results.id,
      generationId: results.generationId, width: references.width, height: references.height, createdAt: characterSheets.createdAt,
    })
    .from(characterSheets)
    .innerJoin(references, eq(references.id, characterSheets.referenceId))
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(
      eq(characterSheets.userId, userId), isNull(references.removedAt),
      or(isNull(references.resultId), isNull(results.deletedAt)),
      name ? ilike(characterSheets.name, likeContains(name)) : undefined,
    ))
    .orderBy(desc(characterSheets.createdAt), desc(characterSheets.referenceId))
    .limit(name ? SHEETS_FOUND_BY_NAME : SHEETS_SHOWN);
  const photos = await photosOfSheets(deps, rows.flatMap((r) => (r.generationId ? [r.generationId] : [])));
  return rows.map((row) => ({
    referenceId: row.referenceId, name: row.name, resultId: row.resultId,
    photos: (row.generationId && photos.get(row.generationId)) || null,
    width: row.width ?? 0, height: row.height ?? 0, createdAt: row.createdAt.toISOString(),
  }));
}

export async function markCharacterSheet(deps: AppDeps, userId: string, input: { referenceId: string; name: string }): Promise<MarkCharacterSheetOutput> {
  const [row] = await deps.db
    .select({ kind: references.kind })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.userId, userId), eq(references.id, input.referenceId), isNull(references.removedAt), isNull(results.deletedAt)));
  if (!row) {
    const [work] = await deps.db.select({ id: results.id }).from(results).where(and(eq(results.userId, userId), eq(results.id, input.referenceId), isNull(results.deletedAt)));
    const message = work
      ? `${input.referenceId} — id работы, а не загрузки. Карта, сгенерированная моделью, — обычная работа: отмечать её не нужно, бери её по id работы в referenceResultIds`
      : `Картинка ${input.referenceId} не найдена среди загрузок пользователя`;
    return { status: "error", code: "not_found", message };
  }
  if (row.kind !== "image") return { status: "error", code: "not_image", message: `${input.referenceId} — видео, а карта — картинка` };
  await deps.db
    .insert(characterSheets)
    .values({ referenceId: input.referenceId, userId, name: input.name, createdAt: deps.clock.now() })
    .onConflictDoUpdate({ target: characterSheets.referenceId, set: { name: input.name } });
  return { status: "ok", referenceId: input.referenceId, name: input.name };
}

async function photosOfSheets(deps: AppDeps, generationIds: string[]): Promise<Map<string, CharacterSheetPhotos>> {
  if (!generationIds.length) return new Map();
  const links = await deps.db
    .select({ generationId: generationReferences.generationId, referenceId: generationReferences.referenceId })
    .from(generationReferences)
    .innerJoin(generations, eq(generations.id, generationReferences.generationId))
    .where(and(inArray(generationReferences.generationId, generationIds), eq(generationReferences.role, "reference"), eq(generations.modelId, CHARACTER_SHEET_MODEL_ID)))
    .orderBy(asc(generationReferences.position));
  const byGen = new Map<string, string[]>();
  for (const link of links) byGen.set(link.generationId, [...(byGen.get(link.generationId) ?? []), link.referenceId]);
  return new Map([...byGen].filter(([, ids]) => ids.length >= 2).map(([id, ids]) => [id, { faceReferenceIds: ids.slice(0, -1), bodyReferenceId: ids.at(-1)! }]));
}

async function ownSheet(deps: AppDeps, userId: string, referenceId: string) {
  const [row] = await deps.db
    .select({ referenceId: characterSheets.referenceId, resultId: references.resultId, deletedAt: results.deletedAt, removedAt: references.removedAt })
    .from(characterSheets)
    .innerJoin(references, eq(references.id, characterSheets.referenceId))
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(characterSheets.userId, userId), eq(characterSheets.referenceId, referenceId)));
  return row;
}

export async function deleteCharacterSheet(deps: AppDeps, userId: string, referenceId: string): Promise<CharacterSheetChangeOutput> {
  const sheet = await ownSheet(deps, userId, referenceId);
  if (!sheet) return sheetNotFound(referenceId);
  const now = deps.clock.now();
  if (sheet.resultId) {
    if (!sheet.deletedAt) {
      await deps.db.update(results).set({ deletedAt: now }).where(eq(results.id, sheet.resultId));
      deps.bus.publish(userId, { type: "result-deleted", data: { id: sheet.resultId } });
    }
  } else if (!sheet.removedAt) {
    await deps.db.update(references).set({ removedAt: now }).where(eq(references.id, referenceId));
  }
  return { status: "ok", referenceId, resultId: sheet.resultId };
}

export async function restoreCharacterSheet(deps: AppDeps, userId: string, referenceId: string): Promise<CharacterSheetChangeOutput> {
  const sheet = await ownSheet(deps, userId, referenceId);
  if (!sheet || (sheet.deletedAt && sheet.deletedAt < purgeCutoff(deps))) return sheetNotFound(referenceId);
  if (sheet.resultId && sheet.deletedAt) {
    const restored = await deps.db
      .update(results)
      .set({ deletedAt: null })
      .where(and(eq(results.id, sheet.resultId), gte(results.deletedAt, purgeCutoff(deps))))
      .returning({ id: results.id });
    if (!restored.length) return sheetNotFound(referenceId);
    for (const item of await feedItemsByIds(deps, [sheet.resultId])) deps.bus.publish(userId, { type: "result-restored", data: item });
  }
  if (sheet.removedAt) await deps.db.update(references).set({ removedAt: null }).where(eq(references.id, referenceId));
  return { status: "ok", referenceId, resultId: sheet.resultId };
}
