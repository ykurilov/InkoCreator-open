// Приём результатов и отказов от поставщиков (картинки, видео, поздние видео, возврат кредитов).
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { ACTUAL_COST_REFUND, failureMessage } from "@shared/failures";
import { editedResult } from "../brush-edit/index.ts";
import * as credits from "../credits/index.ts";
import { withTransaction, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { creditOperations, generations, providerTasks, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logError, logWarning, type LogFields } from "../error-log/index.ts";
import { feedItemsByIds } from "../feed/index.ts";
import { createLimiter, processImage, storeProcessedImage, storeVideo, VideoFileError, type ProcessedImage, type SavedImage, type StoredVideo } from "../files/index.ts";
import { dropUnreferencedFiles } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { ELEVENLABS_MCP_RESULT_HOST } from "../providers/index.ts";
import { isTransientStatus, readBoundedBody, TransientFetchError, withPatience } from "../providers/patience.ts";
import type { EventSource, FailureCode, ProviderEvent, ProviderName } from "../providers/types.ts";
import { canArriveLate, finalStatus, isFinal, statusOfVariants } from "./state.ts";
import { closeFinishedTasks, markTaskKnown, setTaskStatus, taskByExternalId, type ProviderTask } from "./tasks.ts";

export type AcceptDeps = AppDeps & { fetchImage?: (url: string) => Promise<Buffer>; storeVideo?: typeof storeVideo };
type GenerationRow = typeof generations.$inferSelect;
type Target = { source: EventSource; variantIndex: number | null };
type VideoEvent = Extract<ProviderEvent, { kind: "video" }>;
type TaskGuard = Pick<ProviderTask, "provider" | "attempt" | "variantIndex">;
type CloseOptions = {
  lateWatchUntil?: Date | undefined;
  variantIndexes?: number[];
  provider?: GenerationRow["provider"];
  onlyStatuses?: GenerationRow["status"][];
  forTask?: TaskGuard;
  onlyIfOverdue?: boolean;
};

export const MAX_IMAGE_BYTES = 50 * 1024 * 1024, IMAGE_FILE_ATTEMPTS = 5;

const ELEVENLABS_SOURCE: EventSource = { name: "elevenlabs", resultHost: ELEVENLABS_MCP_RESULT_HOST };
const ACCEPT_PARALLEL_TASKS = 4;
const MAX_IMAGE_FAILURE_TRACKED = 5_000;
const processImageSlot = createLimiter(ACCEPT_PARALLEL_TASKS);
const imageFileFailures = new Map<string, number>();
const videoQueues = new Map<string, Promise<unknown>>();

const setImageFileFailure = (imageId: string, count: number) => {
  imageFileFailures.delete(imageId);
  if (imageFileFailures.size >= MAX_IMAGE_FAILURE_TRACKED) imageFileFailures.delete(imageFileFailures.keys().next().value!);
  imageFileFailures.set(imageId, count);
};

export const generationLogFields = (_deps: AppDeps, g: GenerationRow, module = "generation"): LogFields => ({
  module, generationId: g.id, userId: g.userId, model: g.modelId, provider: g.provider, credits: g.pricePerImage * g.count,
});

export async function fetchImage(url: string, maxBytes = MAX_IMAGE_BYTES, host: RegExp = ELEVENLABS_MCP_RESULT_HOST): Promise<Buffer> {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    if (comma < 0) throw new Error("скачивание картинки: некорректный data URI");
    const payload = url.slice(comma + 1);
    const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
    if (Math.floor((payload.length * 3) / 4) - padding > maxBytes) throw new Error("скачивание картинки: больше предела");
    const bytes = Buffer.from(payload, "base64");
    if (bytes.length > maxBytes) throw new Error("скачивание картинки: больше предела");
    return bytes;
  }
  const address = new URL(url);
  if (address.protocol !== "https:" || address.username || address.password || !host.test(address.hostname)) {
    throw new Error(`скачивание картинки: адрес не с адреса поставщика (${address.host})`);
  }
  let response: Response;
  try { response = await fetch(address, { signal: AbortSignal.timeout(60_000), redirect: "error" }); } catch (error) {
    throw new TransientFetchError(`скачивание картинки: ${(error as Error).message}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const msg = `скачивание картинки: HTTP ${response.status}`;
    throw isTransientStatus(response.status) ? new TransientFetchError(msg) : new Error(msg);
  }
  return readBoundedBody(response, maxBytes, "скачивание картинки");
}

export async function acceptProviderEvents(
  deps: AcceptDeps, events: ProviderEvent[], source: EventSource = ELEVENLABS_SOURCE, scope: { keySetId?: string | null } = {},
): Promise<{ failedTasks: string[]; unknownTasks: string[] }> {
  const byTask = new Map<string, ProviderEvent[]>();
  for (const ev of events) { const l = byTask.get(ev.taskId); if (l) l.push(ev); else byTask.set(ev.taskId, [ev]); }
  const failedTasks: string[] = [], unknownTasks: string[] = [], waiting = [...byTask];
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [taskId, taskEvents] = next;
      try { if (!(await acceptTaskEvents(deps, source, taskId, taskEvents, scope))) unknownTasks.push(taskId); }
      catch (error) { logError("generation.accept_failed", error, { module: "generation/accept", details: { taskId } }); failedTasks.push(taskId); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ACCEPT_PARALLEL_TASKS, waiting.length) }, worker));
  return { failedTasks, unknownTasks };
}

async function acceptTaskEvents(deps: AcceptDeps, source: EventSource, taskId: string, events: ProviderEvent[], scope: { keySetId?: string | null }): Promise<boolean> {
  const task = await taskByExternalId(deps, source.name, taskId);
  const [generation] = task
    ? await deps.db.select().from(generations).where(eq(generations.id, task.generationId))
    : [];
  if (!generation) return false;
  if (scope.keySetId !== undefined && (task?.keySetId ?? generation.keySetId) !== scope.keySetId) return false;
  if (generation.provider !== source.name) return true;
  await acceptGenerationEvents(deps, generation, task, { source, variantIndex: task?.variantIndex ?? null }, events);
  await closeFinishedTasks(deps, { [source.name]: source }, [generation.id]);
  return true;
}

async function acceptGenerationEvents(
  deps: AcceptDeps, generation: GenerationRow, task: Awaited<ReturnType<typeof taskByExternalId>>, target: Target, events: ProviderEvent[],
): Promise<void> {
  const videos = events.flatMap((e) => (e.kind === "video" ? [e] : []));
  if (isFinal(generation.status)) {
    if (generation.lateWatchUntil && generation.lateWatchUntil > deps.clock.now() && videos.length) await acceptVideos(deps, generation.id, target, videos);
    else if (videos.length) logWarning("generation.late_video_dropped", "видео пришло после окна позднего прихода, не принято", generationLogFields(deps, generation));
    return;
  }
  if (events.some((e) => e.kind === "image" || e.kind === "video" || e.kind === "processing")) {
    if (generation.status === "submitting" || task?.status === "queued" || task?.status === "submitting") await markTaskKnown(deps, task, generation.id);
  }
  const images = events.flatMap((e) => (e.kind === "image" ? [e] : []));
  const known = new Set(images.length
    ? (await deps.db.select({ uuid: results.providerImageUuid }).from(results).where(and(eq(results.generationId, generation.id), inArray(results.providerImageUuid, images.map((i) => i.imageId))))).map((r) => r.uuid)
    : []);
  const fileErrors: unknown[] = [];
  for (const image of images) {
    if (known.has(image.imageId)) { imageFileFailures.delete(image.imageId); continue; }
    known.add(image.imageId);
    const maxBytes = MAX_IMAGE_BYTES;
    const download = deps.fetchImage ?? (target.source.fetchResult ? async (url: string) => (await target.source.fetchResult!(url, maxBytes)).bytes : (url: string) => fetchImage(url, maxBytes, target.source.resultHost));
    let processed: ProcessedImage;
    try {
      processed = await withPatience(() => processImageSlot(async () => processImage(await editedResult(deps, generation, await download(image.url)))));
    } catch (error) {
      const failures = (imageFileFailures.get(image.imageId) ?? 0) + 1;
      setImageFileFailure(image.imageId, failures);
      if (failures < IMAGE_FILE_ATTEMPTS) fileErrors.push(error);
      else await giveUpImage(deps, generation.id, target, image.imageId, error, task);
      continue;
    }
    imageFileFailures.delete(image.imageId);
    try { await storeImage(deps, generation.id, target.source.name, target.variantIndex, image.imageId, image.costUsd, processed); }
    catch (error) { fileErrors.push(error); }
  }
  if (videos.length) await acceptVideos(deps, generation.id, target, videos).catch((err) => fileErrors.push(err));
  if (fileErrors.length) throw fileErrors[0];

  const failure = events.find((e) => e.kind === "failed");
  if (failure?.kind !== "failed") return;
  if (task) await setTaskStatus(deps, task.id, { status: "failed", errorCode: failure.code });
  const opts = { provider: target.source.name, ...(task ? { forTask: task } : {}) };
  if (target.variantIndex === null) await failGeneration(deps, generation.id, failure.code, failure.message, opts);
  else await failVariants(deps, generation.id, [target.variantIndex], failure.code, failure.message, opts);
}

const lockGeneration = async (tx: Tx, id: string) => (await tx.select().from(generations).where(eq(generations.id, id)).for("update"))[0];

async function findPendingImageSlot(db: AppDeps["db"] | Tx, generationId: string, variantIndex: number | null, imageId: string) {
  const [dup] = await db.select({ id: results.id }).from(results).where(and(eq(results.generationId, generationId), eq(results.providerImageUuid, imageId)));
  if (dup) return null;
  const [slot] = await db.select().from(results)
    .where(and(eq(results.generationId, generationId), eq(results.status, "pending"), variantIndex === null ? undefined : eq(results.variantIndex, variantIndex)))
    .orderBy(asc(results.variantIndex)).limit(1);
  return slot ?? null;
}

const cleanupOrphanResult = (deps: AppDeps, slotId: string | null, originalKey: string, keys: (string | null | undefined)[]) =>
  dropUnreferencedFiles(
    deps.config,
    keys,
    async () =>
      (await deps.db.select({ id: results.id }).from(results).where(slotId ? and(eq(results.id, slotId), eq(results.originalKey, originalKey)) : eq(results.originalKey, originalKey))).length > 0,
    "generation/accept",
  );

async function giveUpImage(
  deps: AcceptDeps,
  generationId: string,
  target: Target,
  imageId: string,
  error: unknown,
  task?: Awaited<ReturnType<typeof taskByExternalId>>,
): Promise<void> {
  imageFileFailures.delete(imageId);
  logError("generation.image_file_lost", error, { module: "generation/accept", generationId, details: { imageId } });
  await withTransaction(deps.db, async (tx) => {
    const generation = await lockGeneration(tx, generationId);
    if (!generation || generation.provider !== target.source.name) return;
    if (task && (await hasCoveringAttemptInTx(tx, generationId, task))) return;
    const slot = await findPendingImageSlot(tx, generationId, target.variantIndex, imageId);
    if (!slot) return;
    await tx.update(results).set({ providerImageUuid: imageId }).where(eq(results.id, slot.id));
    await closeFailedIn(deps, tx, generationId, "unknown", "файл картинки не скачивается", {
      variantIndexes: [slot.variantIndex],
      provider: target.source.name,
      ...(task ? { forTask: task } : {}),
    });
  });
}

async function storeImage(
  deps: AcceptDeps, generationId: string, provider: ProviderName, variantIndex: number | null, imageId: string, costUsd: number | null, processed: ProcessedImage,
): Promise<void> {
  const [preGen] = await deps.db.select().from(generations).where(eq(generations.id, generationId));
  if (!preGen || isFinal(preGen.status) || preGen.provider !== provider) return;
  if (!(await findPendingImageSlot(deps.db, generationId, variantIndex, imageId))) return;

  const saved: SavedImage = await storeProcessedImage(deps.config, preGen.userId, newId(), processed, referencedIn(deps.db));
  let committedSlotId: string | null = null;
  let committed = false;
  try {
    committed = await withTransaction(deps.db, async (tx) => {
      const generation = await lockGeneration(tx, generationId);
      if (!generation || isFinal(generation.status) || generation.provider !== provider) return false;
      const slot = await findPendingImageSlot(tx, generationId, variantIndex, imageId);
      if (!slot) return false;
      committedSlotId = slot.id;
      await tx.update(results).set({
        status: "ready", width: processed.width, height: processed.height,
        originalKey: saved.originalKey, previewKey: saved.previewKey, middleKey: saved.middleKey, thumbKey: saved.thumbKey,
        bytes: saved.bytes, mime: saved.mime, thumbhash: saved.thumbhash, providerImageUuid: imageId,
        providerCostUsd: costUsd === null ? null : costUsd.toFixed(6), readyAt: deps.clock.now(),
      }).where(eq(results.id, slot.id));
      publishResultsAfterCommit(deps, tx, generation.userId, [slot.id]);
      await finalizeIfDone(deps, tx, generation);
      return true;
    });
  } finally {
    if (!committed) {
      await cleanupOrphanResult(deps, committedSlotId, saved.originalKey, [saved.originalKey, saved.previewKey, saved.middleKey, saved.thumbKey]);
    }
  }
}

function inVideoQueue<T>(generationId: string, work: () => Promise<T>): Promise<T> {
  const next = (videoQueues.get(generationId) ?? Promise.resolve()).catch(() => {}).then(work);
  videoQueues.set(generationId, next);
  void next.catch(() => {}).finally(() => { if (videoQueues.get(generationId) === next) videoQueues.delete(generationId); });
  return next;
}

async function acceptVideos(deps: AcceptDeps, generationId: string, target: Target, videos: VideoEvent[]): Promise<void> {
  const errors: unknown[] = [];
  for (const video of videos) await inVideoQueue(generationId, () => acceptVideo(deps, generationId, target.variantIndex, target.source, video)).catch((err) => errors.push(err));
  if (errors.length) throw errors[0];
}

async function videoSlot(deps: AppDeps, db: AppDeps["db"] | Tx, generation: GenerationRow, variantIndex: number | null, videoId: string) {
  const variants = await db.select().from(results).where(eq(results.generationId, generation.id)).orderBy(asc(results.variantIndex));
  if (variants.some((v) => v.providerImageUuid === videoId)) return null;
  const now = deps.clock.now(), own = variantIndex === null ? variants : variants.filter((v) => v.variantIndex === variantIndex);
  return (isFinal(generation.status) ? own.find((v) => canArriveLate(v, generation.lateWatchUntil, now)) : own.find((v) => v.status === "pending")) ?? null;
}

async function acceptVideo(deps: AcceptDeps, generationId: string, variantIndex: number | null, source: EventSource, video: VideoEvent): Promise<void> {
  const [generation] = await deps.db.select().from(generations).where(eq(generations.id, generationId));
  if (!generation) return;
  const slot = await videoSlot(deps, deps.db, generation, variantIndex, video.videoId);
  if (!slot) return;

  let stored: StoredVideo;
  try {
    stored = await (deps.storeVideo ?? storeVideo)(deps.config, {
      userId: generation.userId, resultId: slot.id, source: video.url, allowedHost: source.resultHost,
      ...(source.fetchResultStream ? { fetchStream: source.fetchResultStream } : {}),
      ...(source.fetchResult ? { fetchBuffer: source.fetchResult } : {}),
    });
  } catch (error) {
    if (!(error instanceof VideoFileError) || error.code === "download_failed") throw error;
    logError("generation.video_rejected", error, { ...generationLogFields(deps, generation), details: { videoId: video.videoId, code: error.code } });
    await failVideoVariant(deps, generationId, variantIndex, slot.id, video.videoId);
    return;
  }

  let saved = false;
  try {
    saved = await withTransaction(deps.db, async (tx) => {
      const locked = await lockGeneration(tx, generationId);
      if (!locked) return false;
      const fresh = await videoSlot(deps, tx, locked, variantIndex, video.videoId);
      if (!fresh || fresh.id !== slot.id) return false;
      await tx.update(results).set({
        status: "ready", failureCode: null, ...stored, providerImageUuid: video.videoId,
        providerCostUsd: video.costUsd === null ? null : video.costUsd.toFixed(6), readyAt: deps.clock.now(),
      }).where(eq(results.id, fresh.id));
      publishResultsAfterCommit(deps, tx, locked.userId, [fresh.id]);
      if (isFinal(locked.status)) await recountLateGeneration(deps, tx, locked);
      else await finalizeIfDone(deps, tx, locked);
      return true;
    });
  } finally {
    if (!saved) await cleanupOrphanResult(deps, slot.id, stored.originalKey, [stored.originalKey, stored.previewKey, stored.middleKey, stored.thumbKey, stored.clipKey, stored.lastFrameKey]);
  }
}

async function failVideoVariant(deps: AppDeps, generationId: string, variantIndex: number | null, slotId: string, videoId: string): Promise<void> {
  await withTransaction(deps.db, async (tx) => {
    const generation = await lockGeneration(tx, generationId);
    if (!generation) return;
    const slot = await videoSlot(deps, tx, generation, variantIndex, videoId);
    if (!slot || slot.id !== slotId) return;
    if (isFinal(generation.status)) {
      await tx.update(results).set({ providerImageUuid: videoId }).where(and(eq(results.id, slot.id), eq(results.status, "failed")));
      logWarning("generation.late_video_rejected", "битое позднее видео проигнорировано, сохраняем исходный статус", {
        ...generationLogFields(deps, generation),
        details: { slotId: slot.id, videoId, failureCode: slot.failureCode },
      });
      return;
    }
    await tx.update(results).set({ status: "failed", failureCode: "unknown", providerImageUuid: videoId }).where(eq(results.id, slot.id));
    publishResultsAfterCommit(deps, tx, generation.userId, [slot.id]);
    await refundVariant(deps, tx, generation, slot.variantIndex, "unknown");
    await finalizeIfDone(deps, tx, generation);
  });
}

const totalCost = (variants: { status: string; providerCostUsd: string | null }[]) => {
  const costs = variants.flatMap((v) => (v.status !== "ready" || v.providerCostUsd === null ? [] : [Number(v.providerCostUsd)]));
  return costs.length ? costs.reduce((s, c) => s + c, 0).toFixed(6) : null;
};

export type ExpiredRefundLoss = "none" | "partial" | "full";

export const expiredRefundFailureOptions = (loss: ExpiredRefundLoss): { refunded?: number; partialExpired?: boolean } | undefined =>
  loss === "full" ? { refunded: 0 } : loss === "partial" ? { partialExpired: true } : undefined;

export async function expiredRefundLoss(
  db: AppDeps["db"] | Tx,
  generation: Pick<GenerationRow, "id" | "pricePerImage" | "priceTotal">,
  status: GenerationRow["status"],
  errorCode: string | null,
  variants: { status: string }[],
  refundRows: { amount: number; reason: string | null }[],
): Promise<ExpiredRefundLoss> {
  if (!errorCode) return "none";
  const failedCount = variants.filter((v) => v.status === "failed").length;
  const failureRefunded = refundRows.reduce((s, r) => s + (r.reason === ACTUAL_COST_REFUND ? 0 : r.amount), 0);
  const expectedRefund =
    variants.length === 0 && status === "failed"
      ? generation.priceTotal
      : variants.length === 0 && status === "partial" && generation.pricePerImage > 0 && failureRefunded < generation.pricePerImage
        ? generation.pricePerImage
        : failedCount * generation.pricePerImage;
  if (expectedRefund <= 0) return "none";
  if (failureRefunded >= expectedRefund) return "none";
  const [charge] = await db
    .select({ expiringAmount: creditOperations.expiringAmount })
    .from(creditOperations)
    .where(and(eq(creditOperations.generationId, generation.id), eq(creditOperations.kind, "charge")));
  if ((charge?.expiringAmount ?? 0) >= 0) return "none";
  return failureRefunded === 0 ? "full" : "partial";
}

async function publishGenerationFinalized(
  deps: AppDeps,
  tx: Tx,
  generation: GenerationRow,
  status: GenerationRow["status"],
  errorCode: string | null,
  variants: { status: string }[],
): Promise<void> {
  const refundRows = await tx
    .select({ amount: creditOperations.amount, reason: creditOperations.reason })
    .from(creditOperations)
    .where(and(eq(creditOperations.generationId, generation.id), eq(creditOperations.kind, "refund")));
  const refunded = refundRows.reduce((s, r) => s + r.amount, 0);
  const loss = await expiredRefundLoss(tx, generation, status, errorCode, variants, refundRows);
  tx.afterCommit(() => deps.bus.publish(generation.userId, {
    type: "generation",
    data: { id: generation.id, status, refunded, error: errorCode ? { code: errorCode, message: failureMessage(errorCode, generation.kind, expiredRefundFailureOptions(loss)) } : null },
  }));
}

async function recountLateGeneration(deps: AppDeps, tx: Tx, generation: GenerationRow): Promise<void> {
  const variants = await tx.select({ status: results.status, failureCode: results.failureCode, providerCostUsd: results.providerCostUsd }).from(results).where(eq(results.generationId, generation.id)).orderBy(asc(results.variantIndex));
  const status = statusOfVariants(variants) ?? generation.status;
  const errorCode = status === "completed" ? null : (variants.find((v) => v.status === "failed")?.failureCode ?? generation.errorCode);
  await tx.update(generations).set({ status, errorCode, errorMessage: errorCode ? generation.errorMessage : null, providerCostUsd: totalCost(variants), ...(status === "completed" ? { lateWatchUntil: null } : {}) }).where(eq(generations.id, generation.id));
  await publishGenerationFinalized(deps, tx, generation, status, errorCode, variants);
}

async function runFailClose(deps: AppDeps, generationId: string, code: FailureCode, message: string, options: CloseOptions): Promise<void> {
  await withTransaction(deps.db, (tx) => closeFailedIn(deps, tx, generationId, code, message, options)).catch((error: unknown) => {
    logError("generation.fail_not_closed", error, { module: "generation/accept", generationId, money: true, details: { code, ...(options.variantIndexes ? { variantIndexes: options.variantIndexes } : {}) } });
    throw error;
  });
}

export const failGeneration = (
  deps: AppDeps,
  generationId: string,
  code: FailureCode,
  message: string,
  options: { lateWatchUntil?: Date | undefined; provider?: GenerationRow["provider"]; onlyStatuses?: GenerationRow["status"][]; forTask?: TaskGuard; onlyIfOverdue?: boolean } = {},
) => runFailClose(deps, generationId, code, message, options);
export const failVariants = (
  deps: AppDeps,
  generationId: string,
  variantIndexes: number[],
  code: FailureCode,
  message: string,
  options: { provider?: GenerationRow["provider"]; onlyStatuses?: GenerationRow["status"][]; forTask?: TaskGuard } = {},
) => runFailClose(deps, generationId, code, message, { ...options, variantIndexes });

async function hasCoveringAttemptInTx(tx: Tx, generationId: string, task: TaskGuard): Promise<boolean> {
  const variantMatch = task.variantIndex === null ? isNull(providerTasks.variantIndex) : or(isNull(providerTasks.variantIndex), eq(providerTasks.variantIndex, task.variantIndex));
  const [other] = await tx
    .select({ id: providerTasks.id })
    .from(providerTasks)
    .where(and(eq(providerTasks.generationId, generationId), eq(providerTasks.provider, task.provider), sql`${providerTasks.attempt} <> ${task.attempt}`, variantMatch, inArray(providerTasks.status, ["queued", "submitting", "running"])))
    .limit(1);
  return other !== undefined;
}

async function closeFailedIn(deps: AppDeps, tx: Tx, generationId: string, code: FailureCode, message: string, { lateWatchUntil, variantIndexes, provider, onlyStatuses, forTask, onlyIfOverdue }: CloseOptions): Promise<void> {
  const generation = await lockGeneration(tx, generationId);
  if (!generation || isFinal(generation.status) || (provider && generation.provider !== provider)) return;
  if (onlyStatuses && !onlyStatuses.includes(generation.status)) return;
  if (onlyIfOverdue && generation.deadlineAt.getTime() > deps.clock.now().getTime()) return;
  if (forTask && (await hasCoveringAttemptInTx(tx, generationId, forTask))) return;
  logWarning("generation.failed", `${code}: ${message}`, { ...generationLogFields(deps, generation), details: { code, taskId: generation.providerTaskId, ...(variantIndexes ? { variantIndexes } : {}) } });
  if (lateWatchUntil) {
    const started = generation.status !== "queued" || (await tx.select({ id: providerTasks.id }).from(providerTasks).where(and(eq(providerTasks.generationId, generationId), inArray(providerTasks.status, ["submitting", "running"]))).limit(1)).length > 0;
    if (started) await tx.update(generations).set({ lateWatchUntil }).where(eq(generations.id, generationId));
  }
  const failed = await tx.update(results).set({ status: "failed", failureCode: code })
    .where(and(eq(results.generationId, generationId), eq(results.status, "pending"), variantIndexes ? inArray(results.variantIndex, variantIndexes) : undefined))
    .returning({ id: results.id, variantIndex: results.variantIndex });
  if (variantIndexes) for (const v of failed) await refundVariant(deps, tx, generation, v.variantIndex, code);
  publishResultsAfterCommit(deps, tx, generation.userId, failed.map((r) => r.id));
  await finalizeIfDone(deps, tx, generation, message, code);
}

function publishResultsAfterCommit(deps: AppDeps, tx: Tx, userId: string, resultIds: string[]): void {
  if (!resultIds.length) return;
  tx.afterCommit(async () => { for (const item of await feedItemsByIds(deps, resultIds)) deps.bus.publish(userId, { type: "result", data: item }); });
}

async function finalizeIfDone(
  deps: AppDeps,
  tx: Tx,
  generation: GenerationRow,
  providerMessage?: string,
  fallbackCode?: FailureCode,
): Promise<void> {
  const variants = await tx.select({ variantIndex: results.variantIndex, status: results.status, failureCode: results.failureCode, providerCostUsd: results.providerCostUsd }).from(results).where(eq(results.generationId, generation.id)).orderBy(asc(results.variantIndex));
  if (variants.some((v) => v.status === "pending")) return;
  const ready = variants.filter((v) => v.status === "ready"), failed = variants.filter((v) => v.status === "failed");
  const status = finalStatus(ready.length, generation.count);
  const errorCode = failed[0]?.failureCode ?? (status === "failed" ? (fallbackCode ?? null) : null);
  for (const v of failed) {
    await refundVariant(deps, tx, generation, v.variantIndex, v.failureCode ?? "unknown");
  }
  if (status === "failed" && variants.length === 0 && generation.priceTotal > 0) {
    await refundAmount(deps, tx, generation, 0, generation.priceTotal, errorCode ?? "unknown");
  }
  const errorMessage = errorCode ? (providerMessage ?? generation.errorMessage) : null;
  await tx.update(generations).set({ status, completedAt: deps.clock.now(), errorCode, errorMessage, providerCostUsd: totalCost(variants) }).where(eq(generations.id, generation.id));
  await publishGenerationFinalized(deps, tx, generation, status, errorCode, variants);
}

async function refundAmount(deps: AppDeps, tx: Tx, generation: GenerationRow, variantIndex: number, amount: number, reason: string): Promise<{ refunded: number } | null> {
  if (amount <= 0) return { refunded: 0 };
  const result = await credits.refund(deps, tx, { userId: generation.userId, generationId: generation.id, variantIndex, amount, reason }).catch((error: unknown) => {
    logError("generation.refund_failed", error, { ...generationLogFields(deps, generation), money: true, details: { variantIndex } });
    throw error;
  });
  return result ? { refunded: result.refunded } : null;
}

const refundVariant = (deps: AppDeps, tx: Tx, generation: GenerationRow, variantIndex: number, reason: string) =>
  refundAmount(deps, tx, generation, variantIndex, generation.pricePerImage, reason);
