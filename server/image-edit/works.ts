// Общее у точных правок «Редактора»: загрузка исходника, запись работы и публикация в ленту.
import { and, eq, isNull, or } from "drizzle-orm";
import { CROP_LABEL, CROP_MODEL_ID } from "@shared/api/crop";
import { BACKGROUND_MODEL_ID, LAYERS_MODEL_ID } from "@shared/api/edit-kinds";
import { COLOR_MODEL_ID } from "@shared/api/image-edit";
import { charge } from "../credits/index.ts";
import { withTransaction, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { generationReferences, generations, references, results, type ImageParams } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { feedItemsByIds } from "../feed/index.ts";
import { readFile, saveResultImage, storeProcessedImage, type ProcessedImage } from "../files/index.ts";
import { dropUnreferencedFiles } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";

export type EditSource = { resultId: string } | { referenceId: string };
export type EditOrigin = { clientId: string; requestHash: string };
export type EditModelId = typeof CROP_MODEL_ID | typeof COLOR_MODEL_ID | typeof LAYERS_MODEL_ID | typeof BACKGROUND_MODEL_ID;
export type SourceError = { status: "error"; code: "not_found" | "not_image"; message: string };
export type LoadedSource = { data: Buffer; prompt: string; sourceResultId: string | null; referenceId: string | null };
export type EditWork = {
  modelId: EditModelId; file: Buffer; processed?: ProcessedImage;
  params: Pick<ImageParams, "crop" | "color" | "recipe" | "background">;
  price?: number; costUsd?: number; label: string;
  keySetId?: string | null; priceMarkup?: number | null;
};

const notFound = (id: string): SourceError => ({ status: "error", code: "not_found", message: `Картинка ${id} не найдена среди своих работ и загрузок` });
export const notImage = (id: string): SourceError => ({ status: "error", code: "not_image", message: `${id} — не обычная картинка (видео, SVG или GIF): её так не править` });
const unusable = (key: string) => key.endsWith(".svg") || key.endsWith(".gif");
export const sourceIdOf = (source: EditSource) => ("resultId" in source ? source.resultId : source.referenceId);

export async function loadEditSource(
  deps: AppDeps,
  userId: string,
  source: EditSource,
  options: { includeDeleted?: boolean } = {},
): Promise<LoadedSource | SourceError> {
  const { includeDeleted = false } = options;
  if ("resultId" in source) {
    const [row] = await deps.db
      .select({ result: results, prompt: generations.prompt })
      .from(results)
      .innerJoin(generations, eq(generations.id, results.generationId))
      .where(and(
        eq(results.id, source.resultId),
        eq(results.userId, userId),
        includeDeleted ? undefined : isNull(results.deletedAt),
      ));
    if (!row) return notFound(source.resultId);
    const key = row.result.originalKey ?? "";
    if (row.result.status !== "ready" || row.result.kind !== "image" || !key || unusable(key)) return notImage(source.resultId);
    const file = await readFile(deps.config, key);
    return file ? { data: file.data, prompt: row.prompt, sourceResultId: source.resultId, referenceId: null } : notFound(source.resultId);
  }
  const [row] = await deps.db
    .select({ reference: references, originalKey: results.originalKey, lastFrameKey: results.lastFrameKey })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(
      eq(references.id, source.referenceId),
      eq(references.userId, userId),
      includeDeleted ? undefined : isNull(references.removedAt),
      includeDeleted ? undefined : or(isNull(references.resultId), isNull(results.deletedAt)),
    ));
  if (!row) return notFound(source.referenceId);
  if (row.reference.kind === "video") return notImage(source.referenceId);
  if (row.reference.kind === "audio") {
    return { status: "error", code: "not_image", message: `${source.referenceId} — аудио, а не картинка: править как картинку нельзя. Возьмите картинку из работ или загрузок` };
  }
  const key = row.reference.fileKey ?? (row.reference.source === "video_frame" ? row.lastFrameKey : row.originalKey) ?? "";
  if (!key) return notFound(source.referenceId);
  if (unusable(key)) return notImage(source.referenceId);
  const file = await readFile(deps.config, key);
  return file ? { data: file.data, prompt: CROP_LABEL, sourceResultId: null, referenceId: source.referenceId } : notFound(source.referenceId);
}

export async function editByClientId(
  deps: AppDeps, userId: string, clientId: string,
): Promise<{
  resultId: string | null;
  requestHash: string | null;
  status: (typeof results.$inferSelect)["status"] | null;
  generationStatus: (typeof generations.$inferSelect)["status"];
  deletedAt: Date | null;
} | null> {
  const [row] = await deps.db
    .select({
      resultId: results.id,
      requestHash: generations.requestHash,
      status: results.status,
      generationStatus: generations.status,
      deletedAt: results.deletedAt,
    })
    .from(generations)
    .leftJoin(results, eq(results.generationId, generations.id))
    .where(and(eq(generations.userId, userId), eq(generations.clientId, clientId)));
  return row ?? null;
}

export function editGenerationValues(userId: string, loaded: LoadedSource, work: Omit<EditWork, "file">, origin: EditOrigin, size: { width: number; height: number }, now: Date) {
  return {
    id: newId(), providerTaskId: crypto.randomUUID(), provider: "local" as const, userId, clientId: origin.clientId, requestHash: origin.requestHash,
    prompt: loaded.referenceId ? work.label : loaded.prompt, modelId: work.modelId, kind: "image" as const,
    params: { kind: "image" as const, resolution: `${size.width}×${size.height}`, aspect: `${size.width}:${size.height}`, width: size.width, height: size.height, ...work.params },
    count: 1, pricePerImage: work.price ?? 0, priceTotal: work.price ?? 0, priceVersion: work.modelId,
    sourceResultId: loaded.sourceResultId,
    ...(work.keySetId !== undefined ? { keySetId: work.keySetId } : {}),
    ...(work.priceMarkup !== undefined ? { priceMarkup: work.priceMarkup } : {}),
    ...(work.costUsd === undefined ? {} : { providerCostUsd: work.costUsd.toFixed(6) }),
    createdAt: now,
  };
}

export function publishAfterCommit(deps: AppDeps, tx: Tx, userId: string, resultIds: string[]) {
  tx.afterCommit(async () => {
    for (const item of await feedItemsByIds(deps, resultIds)) deps.bus.publish(userId, { type: "result", data: item });
  });
}

export async function saveEditWork(
  deps: AppDeps, userId: string, loaded: LoadedSource, work: EditWork, origin: EditOrigin,
): Promise<{ resultId: string; width: number; height: number; balance?: number }> {
  const resultId = newId();
  const saved = work.processed
    ? await storeProcessedImage(deps.config, userId, resultId, work.processed, referencedIn(deps.db))
    : await saveResultImage(deps.config, { userId, resultId, data: work.file, referenced: referencedIn(deps.db) });
  const now = deps.clock.now();
  let balance: number | undefined;
  try {
    await withTransaction(deps.db, async (tx) => {
      const values = editGenerationValues(userId, loaded, work, origin, saved, now);
      await tx.insert(generations).values({ ...values, status: "completed", submittedAt: now, completedAt: now, deadlineAt: now });
      if (work.price) balance = (await charge(deps, tx, { userId, generationId: values.id, amount: work.price })).balance;
      await tx.insert(results).values({
        id: resultId, generationId: values.id, userId, variantIndex: 0, kind: "image", status: "ready",
        ...saved, ...(work.costUsd === undefined ? {} : { providerCostUsd: work.costUsd.toFixed(6) }), createdAt: now, readyAt: now,
      });
      if (loaded.referenceId) await tx.insert(generationReferences).values({ generationId: values.id, referenceId: loaded.referenceId, role: "reference", position: 0 });
      publishAfterCommit(deps, tx, userId, [resultId]);
    });
  } catch (error) {
    await dropUnreferencedFiles(
      deps.config, [saved.originalKey, saved.previewKey, saved.middleKey, saved.thumbKey],
      async () => (await deps.db.select({ id: results.id }).from(results).where(eq(results.id, resultId))).length > 0,
      "image-edit/works",
    );
    throw error;
  }
  return { resultId, width: saved.width, height: saved.height, ...(balance === undefined ? {} : { balance }) };
}
