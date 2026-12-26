// Фоновый цикл генераций: отправка задач, опрос статусов, мягкая остановка.
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { videoCatalogFor } from "@shared/video-models";
import { editOf, editTaskInputs, type EditTaskInputs } from "../brush-edit/index.ts";
import type { Notifier } from "../db/notify.ts";
import { generations, providerTasks, results } from "../db/schema.ts";
import { logError, logWarning } from "../error-log/index.ts";
import { keySetsOf } from "../key-sets/registry.ts";
import { REQUEST_TIMEOUT_MS, type Providers } from "../providers/index.ts";
import { MediaUploadError, ProviderPollError, type FailureCode, type GenerationProvider, type GenerationTask, type ImageTask, type ProviderEvent, type VideoTask } from "../providers/types.ts";
import * as references from "../references/index.ts";
import { loadServiceSettings } from "../service-settings/index.ts";
import { acceptProviderEvents, failGeneration, failVariants, generationLogFields, type AcceptDeps } from "./accept.ts";
import { isMcpSyncTaskId, readMcpSyncEvent, saveMcpSyncEvent } from "./mcp-sync.ts";
import { ACTIVE_STATUSES, isFinal } from "./state.ts";
import { withUploadedImages } from "./task-images.ts";
import { claimTasks, closeFinishedTasks, pendingVariantCount, renewedKey, requeueTasklessSubmits, setTaskStatus, settleOrphanSubmits, settleSubmitted, type ProviderTask } from "./tasks.ts";
import { videoTaskSize } from "./video-task.ts";

export type JobTimers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
export type JobsDeps = AcceptDeps & {
  providers?: Providers;
  provider?: GenerationProvider;
  timers?: JobTimers;
  signals?: Notifier;
  pollTiming?: PollTiming;
  safetySweepMs?: number;
};
export type PollTiming = { firstMs: number; stepMs: number; maxMs: number; videoFastMs: number };

export const POLL_FIRST_MS = 2000, POLL_STEP_MS = 1000, POLL_MAX_MS = 5000;
export const VIDEO_POLL_FAST_MS = 5000, VIDEO_POLL_SLOW_MS = 15_000, VIDEO_FAST_PERIOD_MS = 60_000, VIDEO_LATE_POLL_MS = 60_000;
export const POLL_TIMING: PollTiming = { firstMs: POLL_FIRST_MS, stepMs: POLL_STEP_MS, maxMs: POLL_MAX_MS, videoFastMs: VIDEO_POLL_FAST_MS };
export const MEDIA_RETRY_MS = 10_000, MISSING_ADAPTER_RETRY_MS = 10_000, LOST_TASK_MISSES = 3, LOST_TASK_GRACE_MS = 2 * 60_000;
export const SUBMIT_SETTLE_MS = REQUEST_TIMEOUT_MS + 15_000, SETTLE_RESERVE_MS = 30_000, SETTLE_RETRY_MS = 2000;
export const SAFETY_SWEEP_MS = 60_000;
export const SUBMIT_BATCH_LIMIT = 200;
export const GENERATION_WORK_CHANNEL = "inko_generation_work";
export const announceWork = (signals: Notifier | undefined): void => { signals?.notify(GENERATION_WORK_CHANNEL, ""); };

export function reportProviderPriceMismatch(
  generation: Pick<GenerationRow, "id" | "userId" | "modelId" | "provider" | "pricePerImage" | "count">,
  expectedCredits: number,
  actualProviderCredits: number,
  details: Record<string, unknown> = {},
): void {
  if (!Number.isFinite(actualProviderCredits) || actualProviderCredits <= 0) return;
  if (actualProviderCredits === expectedCredits) return;
  logWarning(
    "generation.provider_price_mismatch",
    `фактическая стоимость у поставщика (${actualProviderCredits} кр.) отличается от ожидаемой (${expectedCredits} кр.)`,
    {
      module: "generation/jobs",
      generationId: generation.id,
      userId: generation.userId,
      model: generation.modelId,
      provider: generation.provider,
      credits: expectedCredits,
      money: true,
      details: {
        expectedCredits,
        actualProviderCredits,
        model: generation.modelId,
        generationId: generation.id,
        ...details,
      },
    },
  );
}

const realTimers: JobTimers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
type GenerationRow = typeof generations.$inferSelect;
type SendResult = { kind: "accepted" | "completed" | "uncertain" | "rejected" } | { kind: "retry_later"; afterMs: number };

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) { const k = keyOf(item), list = groups.get(k); if (list) list.push(item); else groups.set(k, [item]); }
  return groups;
}

function createSlot(timers: JobTimers, now: () => number) {
  let handle: unknown = null, at = Infinity;
  return {
    get scheduled() { return handle !== null; },
    schedule(delayMs: number, run: () => void) {
      const target = now() + delayMs;
      if (handle !== null && at <= target) return;
      if (handle !== null) timers.clearTimeout(handle);
      at = target;
      handle = timers.setTimeout(() => { handle = null; at = Infinity; run(); }, delayMs);
    },
    cancel() { if (handle !== null) timers.clearTimeout(handle); handle = null; at = Infinity; },
  };
}

function retryAfterMsOf(params: GenerationRow["params"]): number {
  const raw = (params as Record<string, unknown>).retryAfterAt;
  if (typeof raw !== "string") return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function claimQueued(deps: Pick<AcceptDeps, "db" | "clock">, generationId: string): Promise<boolean> {
  const now = deps.clock.now();
  const [claimed] = await deps.db
    .update(generations)
    .set({
      status: "submitting",
      submittedAt: now,
      params: sql`${generations.params} - 'retryAfterAt'`,
    })
    .where(
      and(
        eq(generations.id, generationId),
        eq(generations.status, "queued"),
        gt(generations.deadlineAt, now),
        sql`COALESCE((${generations.params}->>'retryAfterAt')::timestamptz, '-infinity'::timestamptz) <= ${now.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: generations.id });
  return claimed !== undefined;
}

const withGenerationKeySet = <Row extends { task: ProviderTask; generationKeySetId: string | null }>(row: Row): Row =>
  row.task.keySetId !== null ? row : { ...row, task: { ...row.task, keySetId: row.generationKeySetId } };

export function createGenerationJobs(deps: JobsDeps) {
  const { db } = deps;
  const override: Providers | undefined = deps.providers ?? (deps.provider ? { elevenlabs: deps.provider } : undefined);
  const keySets = keySetsOf(deps), timers = deps.timers ?? realTimers, poll = deps.pollTiming ?? POLL_TIMING;
  const nowMs = () => deps.clock.now().getTime();
  const adapterOf = (name: GenerationRow["provider"], keySetId: string | null) =>
    name !== "elevenlabs" ? undefined : override ? override[name] : keySets.adapter(name, keySetId);
  const loadKeySets = (ids: Iterable<string | null>) => (override ? Promise.resolve() : keySets.load(ids));
  const loadedAdapters = () => (override ? Object.values(override).filter((a): a is GenerationProvider => Boolean(a)) : keySets.adapters());
  const sourceOfTask = (task: Pick<ProviderTask, "provider" | "keySetId">) => adapterOf(task.provider, task.keySetId);

  let stopped = false, leaving = false, submitting = false, submitAgain = false, pollAttempt = 0;
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>) => {
    const t: Promise<void> = work.catch((error) => logError("generation.jobs_failed", error, { module: "generation/jobs" })).finally(() => inFlight.delete(t));
    inFlight.add(t);
  };
  deps = { ...deps, background: track };

  const notBefore = new Map<string, number>(), taskDue = new Map<string, number>(), submitPollDue = new Map<string, number>(), pollBackoffUntil = new Map<string, number>(), missingStreak = new Map<string, number>();
  const sendingNow = new Set<string>(), skippedProviderless = new Set<string>(), sendFailed = new Set<string>(), acceptingVideos = new Set<string>(), pollingNow = new Set<string>();
  const eventKey = (e: ProviderEvent): string =>
    e.kind === "image" ? `image:${e.taskId}:${e.imageId}` :
    e.kind === "video" ? `video:${e.taskId}:${e.videoId}` :
    e.kind === "failed" ? `failed:${e.taskId}:${e.code}` :
    `${e.kind}:${e.taskId}`;
  const loggedPriceMismatches = new Set<string>();
  const notePriceMismatch = (
    gen: Pick<GenerationRow, "id" | "userId" | "modelId" | "provider" | "pricePerImage" | "count">,
    task: Pick<ProviderTask, "id" | "variantIndex">,
    actualProviderCredits: number,
  ) => {
    const expectedCredits = task.variantIndex !== null ? gen.pricePerImage : gen.pricePerImage * gen.count;
    if (actualProviderCredits === expectedCredits) return;
    const dedupeKey = `${task.id}:${actualProviderCredits}`;
    if (loggedPriceMismatches.has(dedupeKey)) return;
    if (loggedPriceMismatches.size >= 5_000) loggedPriceMismatches.clear();
    loggedPriceMismatches.add(dedupeKey);
    reportProviderPriceMismatch(gen, expectedCredits, actualProviderCredits, { providerTaskId: task.id, variantIndex: task.variantIndex });
  };
  const submitSlot = createSlot(timers, nowMs), pollSlot = createSlot(timers, nowMs);
  const schedulePoll = (ms: number) => pollSlot.schedule(ms, () => track(pollPass()));
  const groupKeyOf = (provider: GenerationRow["provider"], keySetId: string | null) => `${provider}|${keySetId ?? ""}`;
  const setGroupBackoff = (key: string, retryAfterMs: number) => {
    const until = nowMs() + Math.max(0, retryAfterMs);
    if (until > (pollBackoffUntil.get(key) ?? 0)) pollBackoffUntil.set(key, until);
  };

  function kick(): void {
    if (stopped || leaving) return;
    if (submitting) { submitAgain = true; return; }
    track(submitPass().catch(retryAfterFailure));
  }

  function retryAfterFailure(error: unknown): never {
    if (!stopped) { if (!leaving) submitSlot.schedule(POLL_MAX_MS, kick); schedulePoll(POLL_MAX_MS); }
    throw error;
  }

  async function submitPass(): Promise<void> {
    submitting = true;
    try {
      do {
        submitAgain = false;
        await expireOverdue();
        let cursor: { createdAt: Date; id: string } | null = null;
        let dispatched = 0;
        let exhausted = false;
        const seenQueuedIds = new Set<string>();

        while (dispatched < SUBMIT_BATCH_LIMIT && !stopped && !leaving) {
          const batch: GenerationRow[] = await db
            .select()
            .from(generations)
            .where(
              cursor
                ? and(
                    eq(generations.status, "queued"),
                    or(gt(generations.createdAt, cursor.createdAt), and(eq(generations.createdAt, cursor.createdAt), gt(generations.id, cursor.id))),
                  )
                : eq(generations.status, "queued"),
            )
            .orderBy(asc(generations.createdAt), asc(generations.id))
            .limit(SUBMIT_BATCH_LIMIT);
          if (batch.length === 0) {
            exhausted = true;
            break;
          }
          const last = batch[batch.length - 1]!;
          cursor = { createdAt: last.createdAt, id: last.id };
          const now = nowMs();
          for (const g of batch) seenQueuedIds.add(g.id);
          await loadKeySets(batch.map((g) => g.keySetId));

          let brokeEarly = false;
          for (const g of batch) {
            if (dispatched >= SUBMIT_BATCH_LIMIT || stopped || leaving) {
              brokeEarly = true;
              break;
            }
            if (sendingNow.has(g.id)) continue;
            if (!adapterOf(g.provider, g.keySetId)) {
              if (g.provider === "local") continue;
              if (!skippedProviderless.has(g.id)) {
                skippedProviderless.add(g.id);
                logWarning("generation.provider_missing", `поставщик ${g.provider} не подключён у этой копии или в наборе ключей генерации: работу отправит другая копия или закроет срок`, { ...generationLogFields(deps, g, "generation/jobs"), details: { keySetId: g.keySetId } });
              }
              if (!stopped && !leaving) submitSlot.schedule(Math.max(0, Math.min(MISSING_ADAPTER_RETRY_MS, g.deadlineAt.getTime() - now)), kick);
              continue;
            }
            const after = Math.max(notBefore.get(g.id) ?? 0, retryAfterMsOf(g.params));
            if (after <= now) { dispatched += 1; track(submitOne(g).catch(retryAfterFailure)); }
            else submitSlot.schedule(Math.max(0, Math.min(after, g.deadlineAt.getTime()) - now), kick);
          }

          if (!brokeEarly && batch.length < SUBMIT_BATCH_LIMIT) {
            exhausted = true;
            break;
          }
        }

        if (exhausted) {
          for (const id of skippedProviderless) if (!seenQueuedIds.has(id)) skippedProviderless.delete(id);
        }
        if (!exhausted && dispatched > 0 && !stopped && !leaving) {
          submitSlot.schedule(poll.firstMs, kick);
        }
      } while (submitAgain && !stopped && !leaving);
    } finally { submitting = false; }
  }

  const withAdapterImages = <T extends ImageTask | VideoTask>(adapter: GenerationProvider, task: T): Promise<T> | T =>
    adapter.uploadImage ? withUploadedImages(task, (dataUri) => adapter.uploadImage!(dataUri)) : task;

  async function taskOf(generation: GenerationRow, adapter: GenerationProvider): Promise<GenerationTask> {
    const { params } = generation;
    if (params.kind === "video") {
      const prices = (await loadServiceSettings(db)).elevenlabsPrices;
      const model = videoCatalogFor(prices).find((m) => m.id === generation.modelId);
      if (!model) throw new Error(`модели видео ${generation.modelId} нет в каталоге`);
      const inputs = await references.videoInputsForGeneration(deps, generation.id, adapter, generation.keySetId);
      return withAdapterImages(adapter, {
        kind: "video", taskId: generation.providerTaskId, modelId: generation.modelId, prompt: generation.prompt,
        duration: params.duration, size: videoTaskSize(model, params, { frames: inputs.frames.length, videos: inputs.videoReferences.length }),
        resolution: params.resolution, aspect: params.aspect, ...(model.sound.kind === "toggle" ? { sound: params.sound === "on" } : {}),
        frames: inputs.frames, references: inputs.references,
        ...(inputs.videoReferences.length > 0 ? { videoReferences: inputs.videoReferences } : {}),
        ...(inputs.audioReferences.length > 0 ? { audioReferences: inputs.audioReferences } : {}),
        count: generation.count,
      });
    }
    const edit = editOf(generation), samples = await references.dataUrisForGeneration(deps, generation.id, adapter, generation.keySetId);
    const inputs: EditTaskInputs<(typeof samples)[number]> = edit
      ? await editTaskInputs(deps, generation, edit, samples)
      : { prompt: generation.prompt, references: samples };
    return withAdapterImages(adapter, {
      taskId: generation.providerTaskId, modelId: generation.modelId, prompt: inputs.prompt,
      width: params.width, height: params.height,
      resolution: params.resolution, aspect: params.aspect, quality: params.quality,
      ...(params.background ? { background: params.background } : {}),
      count: generation.count, references: inputs.references,
    });
  }

  async function submitOne(generation: GenerationRow): Promise<void> {
    if (stopped || leaving) return;
    sendingNow.add(generation.id);
    try { await sendOne(generation); } finally { sendingNow.delete(generation.id); }
  }

  async function sendOne(generation: GenerationRow): Promise<void> {
    if (!override && generation.keySetId) await keySets.refreshIfStale?.(generation.keySetId);
    const adapter = adapterOf(generation.provider, generation.keySetId);
    if (!adapter) return;
    if (!(await claimQueued(deps, generation.id))) { if (generation.deadlineAt.getTime() <= nowMs()) await expireOverdue(); return; }
    notBefore.delete(generation.id);

    let task: GenerationTask;
    const touchBuild = setInterval(() => {
      void db.update(generations).set({ submittedAt: deps.clock.now() }).where(and(eq(generations.id, generation.id), eq(generations.status, "submitting"))).catch(() => {});
    }, 25_000);
    touchBuild.unref();
    try {
      task = await taskOf(generation, adapter);
    } catch (error) {
      if (error instanceof MediaUploadError && error.retryable) {
        logWarning("generation.media_upload_retry", error, generationLogFields(deps, generation, "generation/jobs"));
        const rawRetryAfter = typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
        const delayMs = Math.max(MEDIA_RETRY_MS, rawRetryAfter);
        const now = nowMs();
        const retryAtMs = now + delayMs;
        const retryAtIso = new Date(retryAtMs).toISOString();
        await db
          .update(generations)
          .set({
            status: "queued",
            params: sql`jsonb_set(${generations.params}, '{retryAfterAt}', to_jsonb(${retryAtIso}::text), true)`,
          })
          .where(and(eq(generations.id, generation.id), eq(generations.status, "submitting")));
        notBefore.set(generation.id, retryAtMs);
        submitSlot.schedule(Math.max(0, Math.min(delayMs, generation.deadlineAt.getTime() - now)), kick);
        return;
      }
      logError("generation.task_build_failed", error, generationLogFields(deps, generation, "generation/jobs"));
      const code: FailureCode = error instanceof MediaUploadError ? (error.code ?? "reference_rejected") : "unknown";
      const message = String(error);
      const existingTasks = await db
        .select({ id: providerTasks.id, variantIndex: providerTasks.variantIndex, status: providerTasks.status })
        .from(providerTasks)
        .where(eq(providerTasks.generationId, generation.id));
      const hasRunningOrDone = existingTasks.some((t) => t.status === "running" || t.status === "completed");
      if (!hasRunningOrDone) {
        await failGeneration(deps, generation.id, code, message, { onlyStatuses: ["submitting"] });
        await closeFinishedTasks(deps, sourceOfTask, [generation.id]);
        return;
      }
      const hasWholeRunning = existingTasks.some((t) => t.variantIndex === null && t.status === "running");
      if (hasWholeRunning) {
        for (const t of existingTasks) {
          if (t.status === "queued" || t.status === "submitting") {
            await setTaskStatus(deps, t.id, { status: "failed", errorCode: code }, ["queued", "submitting"]);
          }
        }
      } else {
        const protectedVariants = new Set(
          existingTasks.filter((t) => (t.status === "running" || t.status === "completed") && t.variantIndex !== null).map((t) => t.variantIndex!),
        );
        for (const t of existingTasks) {
          if ((t.status === "queued" || t.status === "submitting") && (t.variantIndex === null || !protectedVariants.has(t.variantIndex))) {
            await setTaskStatus(deps, t.id, { status: "failed", errorCode: code }, ["queued", "submitting"]);
          }
        }
        const toFail = Array.from({ length: generation.count }, (_, i) => i).filter((i) => !protectedVariants.has(i));
        if (toFail.length > 0) await failVariants(deps, generation.id, toFail, code, message, { onlyStatuses: ["submitting"] });
      }
      const next = await settleSubmitted(deps, generation.id);
      await closeFinishedTasks(deps, sourceOfTask, [generation.id]);
      if (next === "running") schedulePoll(generation.kind === "video" ? poll.videoFastMs : poll.firstMs);
      return;
    } finally {
      clearInterval(touchBuild);
    }
    if (generation.deadlineAt.getTime() <= nowMs()) { await expireOverdue(); return; }
    const [stillOwned] = await db.update(generations).set({ submittedAt: deps.clock.now() })
      .where(and(eq(generations.id, generation.id), eq(generations.status, "submitting"))).returning({ id: generations.id });
    if (!stillOwned) return;

    const rows = (await claimTasks(deps, generation, adapter)).sort((a, b) => (a.variantIndex ?? -1) - (b.variantIndex ?? -1));
    const sent = await Promise.all(rows.map((row) => sendTask(adapter, generation, task, row)));
    const hasRetryLater = sent.some((r) => r.kind === "retry_later");
    const retryAfter = Math.max(0, ...sent.flatMap((r) => (r.kind === "retry_later" ? [r.afterMs] : [])));
    const retryAtMs = hasRetryLater && retryAfter > 0 ? nowMs() + retryAfter : undefined;
    if (hasRetryLater) notBefore.set(generation.id, nowMs() + retryAfter);
    const next = await settleSubmitted(deps, generation.id, retryAtMs !== undefined ? new Date(retryAtMs) : undefined);
    if (next === "queued") submitSlot.schedule(Math.max(0, Math.min(retryAfter, generation.deadlineAt.getTime() - nowMs())), kick);
    if (sent.some((r) => r.kind === "uncertain")) schedulePoll(poll.firstMs);
    if (next !== "submitting" && next !== "closed" && sent.some((r) => r.kind === "accepted")) { pollAttempt = 0; schedulePoll(generation.kind === "video" ? poll.videoFastMs : poll.firstMs); }
  }

  async function touchSubmitting(row: ProviderTask, now = deps.clock.now()): Promise<boolean> {
    const [touched] = await db.update(providerTasks).set({ submittedAt: now }).where(and(eq(providerTasks.id, row.id), eq(providerTasks.status, "submitting"))).returning({ id: providerTasks.id });
    if (!touched) return false;
    await db.update(generations).set({ submittedAt: now }).where(and(eq(generations.id, row.generationId), eq(generations.status, "submitting")));
    return true;
  }

  async function confirmActiveBeforeSubmit(row: ProviderTask): Promise<boolean> {
    const now = deps.clock.now();
    const [active] = await db.select({ taskStatus: providerTasks.status, genStatus: generations.status, deadlineAt: generations.deadlineAt })
      .from(providerTasks).innerJoin(generations, eq(generations.id, providerTasks.generationId)).where(eq(providerTasks.id, row.id));
    if (!active || active.taskStatus !== "submitting" || isFinal(active.genStatus) || active.deadlineAt.getTime() <= now.getTime()) return false;
    if (row.variantIndex !== null) {
      const [variant] = await db.select({ status: results.status }).from(results).where(and(eq(results.generationId, row.generationId), eq(results.variantIndex, row.variantIndex)));
      if (!variant || variant.status !== "pending") return false;
    }
    return touchSubmitting(row, now);
  }

  async function failTaskAndTarget(row: ProviderTask, code: Parameters<typeof failGeneration>[2], message: string): Promise<void> {
    await setTaskStatus(deps, row.id, { status: "failed", errorCode: code }, ["submitting"]);
    const opts = { forTask: row };
    if (row.variantIndex === null) await failGeneration(deps, row.generationId, code, message, opts);
    else await failVariants(deps, row.generationId, [row.variantIndex], code, message, opts);
  }

  async function sendTask(adapter: GenerationProvider, generation: GenerationRow, task: GenerationTask, row: ProviderTask): Promise<SendResult> {
    const fields = generationLogFields(deps, generation, "generation/jobs");
    let outcome;
    try {
      const count = row.variantIndex !== null ? 1 : row.attempt > 1 ? Math.max(1, await pendingVariantCount(deps, generation.id)) : generation.count;
      const payload = { ...task, taskId: row.idempotencyKey, count };
      outcome = await adapter.submit(payload, {
        beforeSubmit: () => confirmActiveBeforeSubmit(row),
        touch: async () => { await touchSubmitting(row); },
        onExternalId: async (externalId) => {
          await db
            .update(providerTasks)
            .set({ externalId })
            .where(and(eq(providerTasks.id, row.id), eq(providerTasks.status, "submitting")));
        },
        onActualProviderCredits: (actual) => notePriceMismatch(generation, row, actual),
      });
    } catch (error) {
      logWarning("generation.submit_uncertain", error, { ...fields, details: { key: row.idempotencyKey } });
      sendFailed.add(row.id);
      return { kind: "uncertain" };
    }
    if (outcome.kind === "accepted") {
      const externalId = outcome.externalId ?? row.externalId;
      if (!externalId) {
        logWarning("generation.submit_no_task_id", "поставщик принял задачу без номера", { ...fields, details: { key: row.idempotencyKey } });
        sendFailed.add(row.id);
        return { kind: "uncertain" };
      }
      if (outcome.immediateEvent && isMcpSyncTaskId(externalId)) {
        try {
          await saveMcpSyncEvent(deps.config, externalId, outcome.immediateEvent);
        } catch (error) {
          logWarning("generation.mcp_sync_save_failed", error, { ...fields, details: { taskId: externalId } });
        }
      }
      await setTaskStatus(deps, row.id, { status: "running", externalId }, ["submitting"]);
      if (outcome.immediateEvent) {
        const event = outcome.immediateEvent;
        const acceptNow = () => acceptProviderEvents(deps, [event], adapter, { keySetId: generation.keySetId })
          .catch((error) => logError("generation.immediate_accept_failed", error, { ...fields, details: { taskId: externalId } }));
        if (event.kind === "video") { acceptingVideos.add(row.id); try { await acceptNow(); } finally { acceptingVideos.delete(row.id); } }
        else await acceptNow();
        const [updated] = await db.select({ status: providerTasks.status }).from(providerTasks).where(eq(providerTasks.id, row.id));
        if (updated && updated.status !== "running") return { kind: "completed" };
      }
      return { kind: "accepted" };
    }
    if (outcome.kind === "retry_later") {
      await setTaskStatus(
        deps,
        row.id,
        {
          status: "queued",
          ...(adapter.taskIds === "theirs" ? { externalId: null } : {}),
          ...(outcome.renewKey && { idempotencyKey: renewedKey(row.idempotencyKey) }),
        },
        ["submitting"],
      );
      return { kind: "retry_later", afterMs: outcome.afterMs };
    }
    if (outcome.kind === "rejected") { await failTaskAndTarget(row, outcome.code, outcome.message); return { kind: "rejected" }; }
    if (generation.deadlineAt.getTime() <= nowMs()) await expireOverdue();
    await closeFinishedTasks(deps, sourceOfTask, [generation.id]);
    return { kind: "rejected" };
  }

  async function expireOverdue(): Promise<void> {
    const overdue = await db
      .select({ id: generations.id, kind: generations.kind })
      .from(generations)
      .where(
        and(
          inArray(generations.status, ACTIVE_STATUSES),
          lte(generations.deadlineAt, deps.clock.now()),
          sql`NOT EXISTS (SELECT 1 FROM edit_saves e WHERE e.generation_id = ${generations.id})`,
        ),
      );
    const closedIds: string[] = [];
    for (const { id, kind } of overdue) {
      notBefore.delete(id);
      const lateWatchUntil = kind === "video" ? new Date(nowMs() + deps.config.videoLateWatchMs) : undefined;
      await failGeneration(deps, id, "timeout", "generation deadline exceeded", { lateWatchUntil, onlyIfOverdue: true })
        .then(() => closedIds.push(id))
        .catch(() => {});
    }
    if (closedIds.length) await closeFinishedTasks(deps, sourceOfTask, closedIds).catch(() => {});
  }

  async function verifySubmitting(): Promise<void> {
    const settledBefore = nowMs() - SUBMIT_SETTLE_MS;
    const rows = await db
      .select({
        task: providerTasks,
        kind: generations.kind,
        generationSubmittedAt: generations.submittedAt,
        generationKeySetId: generations.keySetId,
        userId: generations.userId,
        modelId: generations.modelId,
        provider: generations.provider,
        pricePerImage: generations.pricePerImage,
        count: generations.count,
      })
      .from(providerTasks).innerJoin(generations, eq(generations.id, providerTasks.generationId))
      .where(and(eq(providerTasks.status, "submitting"), eq(generations.status, "submitting")))
      .then((found) => found.map(withGenerationKeySet));
    const at = nowMs();
    const present = new Set(rows.map(({ task }) => task.id));
    for (const id of sendFailed) if (!present.has(id)) sendFailed.delete(id);
    for (const [id, until] of submitPollDue) if (!present.has(id) || until <= at) submitPollDue.delete(id);
    const candidates = rows
      .filter(({ task, generationSubmittedAt }) => !sendingNow.has(task.generationId) && (sendFailed.has(task.id) || ((task.submittedAt ?? generationSubmittedAt)?.getTime() ?? 0) <= settledBefore));
    if (!candidates.length) return;

    const requeue: ProviderTask[] = [], lost: ProviderTask[] = [];
    await loadKeySets(candidates.map(({ task }) => task.keySetId));
    for (const [groupKey, group] of groupBy(candidates, ({ task }) => groupKeyOf(task.provider, task.keySetId))) {
      const adapter = adapterOf(group[0]!.task.provider, group[0]!.task.keySetId);
      if (!adapter) continue;
      const unnumbered = group.filter(({ task }) => task.externalId === null).map(({ task }) => task);
      const stillUnnumbered: ProviderTask[] = [];
      for (const task of unnumbered) {
        const syncExternalId = `mcp-sync:${task.idempotencyKey}`;
        let recovered: ProviderEvent | null;
        try {
          recovered = await readMcpSyncEvent(deps.config, syncExternalId);
        } catch (error) {
          logWarning("generation.mcp_sync_read_failed", error, {
            module: "generation/jobs",
            generationId: task.generationId,
            provider: task.provider,
            details: { taskId: syncExternalId },
          });
          continue;
        }
        if (recovered) {
          const [claimed] = await db
            .update(providerTasks)
            .set({ status: "running", externalId: syncExternalId })
            .where(and(eq(providerTasks.id, task.id), eq(providerTasks.status, "submitting"), isNull(providerTasks.externalId)))
            .returning({ id: providerTasks.id });
          sendFailed.delete(task.id);
          if (claimed) {
            const eventToAccept = recovered.taskId === syncExternalId ? recovered : { ...recovered, taskId: syncExternalId };
            await acceptProviderEvents(deps, [eventToAccept], adapter, { keySetId: task.keySetId });
          }
          continue;
        }
        stillUnnumbered.push(task);
      }
      if (adapter.uncertainSubmit === "fail") lost.push(...stillUnnumbered); else requeue.push(...stillUnnumbered);
      const pollAt = nowMs();
      const checked = group.filter(({ task }) => task.externalId !== null && !pollingNow.has(task.id) && (submitPollDue.get(task.id) ?? 0) <= pollAt);
      if (!checked.length || (pollBackoffUntil.get(groupKey) ?? 0) > pollAt) continue;
      const checkedByExtId = new Map(checked.map((r) => [r.task.externalId!, r]));
      const handledByCallback = new Set<string>();
      const seenExtIds = new Set<string>();
      const erroredTaskIds = new Set<string>();
      for (const { task } of checked) pollingNow.add(task.id);
      try {
        let events: ProviderEvent[], hadBackoff = false;
        try {
          events = await adapter.poll(checked.map(({ task }) => task.externalId!), {
            verifyUnknown: true,
            kinds: new Map(checked.map(({ task, kind }) => [task.externalId!, kind])),
            onBackoff: (ms) => { hadBackoff = true; setGroupBackoff(groupKey, ms); },
            onEvent: async (event) => {
              seenExtIds.add(event.taskId);
              if (event.kind === "unknown_task") return;
              const hit = checkedByExtId.get(event.taskId);
              if (hit) missingStreak.delete(hit.task.id);
              handledByCallback.add(eventKey(event));
              await acceptProviderEvents(deps, [event], adapter, { keySetId: group[0]!.task.keySetId });
            },
            onTaskError: (extId, retryAfterMs) => {
              const hit = checkedByExtId.get(extId);
              if (!hit) return;
              erroredTaskIds.add(hit.task.id);
              const dueAt = nowMs() + Math.max(0, retryAfterMs);
              if (dueAt > (submitPollDue.get(hit.task.id) ?? 0)) submitPollDue.set(hit.task.id, dueAt);
            },
            readSyncEvent: (id) => readMcpSyncEvent(deps.config, id),
            onActualProviderCredits: (extId, actual) => {
              const hit = checkedByExtId.get(extId);
              if (hit) notePriceMismatch({ id: hit.task.generationId, userId: hit.userId, modelId: hit.modelId, provider: hit.provider, pricePerImage: hit.pricePerImage, count: hit.count }, hit.task, actual);
            },
          });
        } catch (error) {
          if (error instanceof ProviderPollError) {
            if (error.abortBatch) {
              setGroupBackoff(groupKey, error.retryAfterMs);
            } else {
              const dueAt = nowMs() + Math.max(0, error.retryAfterMs);
              for (const { task } of checked) {
                if (erroredTaskIds.has(task.id) || seenExtIds.has(task.externalId!)) continue;
                if (dueAt > (submitPollDue.get(task.id) ?? 0)) submitPollDue.set(task.id, dueAt);
              }
            }
            continue;
          }
          throw error;
        }
        const checkedAt = nowMs();
        for (const e of events) seenExtIds.add(e.taskId);
        if (!hadBackoff) {
          for (const { task } of checked) {
            if (!seenExtIds.has(task.externalId!) && !erroredTaskIds.has(task.id)) {
              const dueAt = checkedAt + poll.maxMs;
              if (dueAt > (submitPollDue.get(task.id) ?? 0)) submitPollDue.set(task.id, dueAt);
            }
          }
        }
        const unknown = new Set(events.flatMap((e) => (e.kind === "unknown_task" ? [e.taskId] : [])));
        for (const { task, generationSubmittedAt } of checked) {
          if (!unknown.has(task.externalId!)) {
            if (seenExtIds.has(task.externalId!)) missingStreak.delete(task.id);
            continue;
          }
          if (adapter.uncertainSubmit === "fail") {
            const misses = (missingStreak.get(task.id) ?? 0) + 1;
            missingStreak.set(task.id, misses);
            const sentAt = (task.submittedAt ?? generationSubmittedAt ?? task.createdAt)?.getTime() ?? checkedAt;
            if (misses >= LOST_TASK_MISSES && checkedAt - sentAt >= LOST_TASK_GRACE_MS) {
              missingStreak.delete(task.id);
              lost.push(task);
            }
          } else {
            requeue.push(task);
          }
        }
        if (missingStreak.size > 10_000) missingStreak.clear();
        const remaining = events.filter((e) => e.kind !== "unknown_task" && !handledByCallback.has(eventKey(e)));
        if (remaining.length) await acceptProviderEvents(deps, remaining, adapter, { keySetId: group[0]!.task.keySetId });
      } finally {
        for (const { task } of checked) pollingNow.delete(task.id);
      }
    }
    for (const task of requeue) {
      const adapter = adapterOf(task.provider, task.keySetId);
      await setTaskStatus(deps, task.id, { status: "queued", ...(adapter?.taskIds === "theirs" ? { externalId: null } : {}) }, ["submitting"]);
      sendFailed.delete(task.id);
      submitPollDue.delete(task.id);
      missingStreak.delete(task.id);
    }
    const settledBeforeDate = new Date(settledBefore);
    const lostGraceBeforeDate = new Date(nowMs() - LOST_TASK_GRACE_MS);
    for (const task of lost) {
      const wasLocalFail = sendFailed.has(task.id);
      const staleWhere =
        task.externalId === null
          ? wasLocalFail
            ? and(eq(providerTasks.id, task.id), eq(providerTasks.status, "submitting"), isNull(providerTasks.externalId))
            : and(eq(providerTasks.id, task.id), eq(providerTasks.status, "submitting"), isNull(providerTasks.externalId), or(isNull(providerTasks.submittedAt), lte(providerTasks.submittedAt, settledBeforeDate)))
          : and(eq(providerTasks.id, task.id), eq(providerTasks.status, "submitting"), eq(providerTasks.externalId, task.externalId), or(isNull(providerTasks.submittedAt), lte(providerTasks.submittedAt, lostGraceBeforeDate)));
      const [marked] = await db.update(providerTasks).set({ status: "failed", errorCode: "provider_unavailable", completedAt: deps.clock.now() }).where(staleWhere).returning({ id: providerTasks.id });
      sendFailed.delete(task.id);
      submitPollDue.delete(task.id);
      missingStreak.delete(task.id);
      if (!marked) continue;
      const msg = `${task.provider}: неясно, принята ли задача; повтор мог бы создать вторую платную генерацию`;
      logError("generation.submit_uncertain", msg, { module: "generation/jobs", generationId: task.generationId, provider: task.provider, money: true, details: { key: task.idempotencyKey, variantIndex: task.variantIndex } });
      const opts = { forTask: task };
      if (task.variantIndex === null) await failGeneration(deps, task.generationId, "provider_unavailable", msg, opts);
      else await failVariants(deps, task.generationId, [task.variantIndex], "provider_unavailable", msg, opts);
    }
    let requeued = false;
    for (const id of new Set(candidates.map(({ task }) => task.generationId))) if ((await settleSubmitted(deps, id)) === "queued") requeued = true;
    if (requeued) kick();
  }

  const lateVideoWhere = () => and(eq(generations.kind, "video"), inArray(generations.status, ["failed", "partial"]), gt(generations.lateWatchUntil, deps.clock.now()));
  const runningTasks = () =>
    db.select({
      task: providerTasks,
      kind: generations.kind,
      status: generations.status,
      generationSubmittedAt: generations.submittedAt,
      generationKeySetId: generations.keySetId,
      userId: generations.userId,
      modelId: generations.modelId,
      provider: generations.provider,
      pricePerImage: generations.pricePerImage,
      count: generations.count,
    })
      .from(providerTasks).innerJoin(generations, eq(generations.id, providerTasks.generationId))
      .where(
        or(
          and(eq(providerTasks.status, "running"), inArray(generations.status, ACTIVE_STATUSES)),
          and(inArray(providerTasks.status, ["running", "submitting"]), isNotNull(providerTasks.externalId), lateVideoWhere()),
        ),
      )
      .then((found) => found.map(withGenerationKeySet));

  function pollInterval(row: Awaited<ReturnType<typeof runningTasks>>[number], at: number): number | null {
    const adapter = adapterOf(row.task.provider, row.task.keySetId), providerMin = adapter?.minPollIntervalMs ?? null;
    if (row.kind !== "video") return providerMin;
    const age = at - ((row.task.submittedAt ?? row.generationSubmittedAt)?.getTime() ?? at);
    const video = isFinal(row.status) ? VIDEO_LATE_POLL_MS : age < VIDEO_FAST_PERIOD_MS ? poll.videoFastMs : VIDEO_POLL_SLOW_MS;
    return Math.max(video, adapter?.minVideoPollIntervalMs ?? providerMin ?? 0);
  }

  function lostAsFailed(adapter: GenerationProvider, events: ProviderEvent[], group: { task: ProviderTask }[], at: number): ProviderEvent[] {
    if (adapter.taskIds !== "theirs") return events;
    const taskOf = new Map(group.map(({ task }) => [task.externalId!, task])), out: ProviderEvent[] = [];
    for (const event of events) {
      const task = taskOf.get(event.taskId);
      if (event.kind !== "unknown_task") { if (task) missingStreak.delete(task.id); out.push(event); continue; }
      const key = task?.id ?? event.taskId, misses = (missingStreak.get(key) ?? 0) + 1;
      missingStreak.set(key, misses);
      const sentAt = task?.submittedAt?.getTime() ?? task?.createdAt?.getTime() ?? at;
      if (misses < LOST_TASK_MISSES || at - sentAt < LOST_TASK_GRACE_MS) continue;
      missingStreak.delete(key);
      out.push({ kind: "failed", taskId: event.taskId, code: "provider_unavailable", message: `${adapter.name}: задачи нет у поставщика` });
    }
    if (missingStreak.size > 10_000) missingStreak.clear();
    return out;
  }

  async function pollRunning(): Promise<void> {
    const rows = await runningTasks(), at = nowMs(), present = new Set(rows.map(({ task }) => task.id));
    for (const id of taskDue.keys()) if (!present.has(id)) taskDue.delete(id);
    for (const [key, until] of pollBackoffUntil) if (until <= at) pollBackoffUntil.delete(key);
    await loadKeySets(rows.map(({ task }) => task.keySetId));
    const due = rows.filter(
      ({ task }) =>
        task.externalId !== null &&
        adapterOf(task.provider, task.keySetId) &&
        !acceptingVideos.has(task.id) &&
        !pollingNow.has(task.id) &&
        (pollBackoffUntil.get(groupKeyOf(task.provider, task.keySetId)) ?? 0) <= at &&
        (taskDue.get(task.id) ?? at) <= at,
    );
    if (!due.length) return;

    const outcomes = await Promise.allSettled(
      [...groupBy(due, (r) => groupKeyOf(r.task.provider, r.task.keySetId)).entries()].map(async ([groupKey, group]) => {
        const { provider, keySetId } = group[0]!.task, adapter = adapterOf(provider, keySetId)!;
        const groupByExtId = new Map(group.map((r) => [r.task.externalId!, r]));
        const rowOf = new Map(group.map(({ task }) => [task.externalId!, task.id]));
        const handledByCallback = new Set<string>();
        const seenExtIds = new Set<string>();
        const erroredTaskIds = new Set<string>();
        for (const row of group) pollingNow.add(row.task.id);

        const acceptBatch = async (batch: ProviderEvent[]) => {
          if (!batch.length) return;
          const videoTasks = new Set(batch.flatMap((e) => (e.kind === "video" ? [e.taskId] : [])));
          for (const extId of videoTasks) {
            const rowId = rowOf.get(extId) ?? extId;
            if (acceptingVideos.has(rowId)) continue;
            acceptingVideos.add(rowId);
            track(
              acceptProviderEvents(deps, batch.filter((e) => e.taskId === extId), adapter, { keySetId })
                .then(() => undefined)
                .finally(() => acceptingVideos.delete(rowId)),
            );
          }
          const nonVideo = batch.filter((e) => !videoTasks.has(e.taskId));
          if (nonVideo.length) await acceptProviderEvents(deps, nonVideo, adapter, { keySetId });
        };

        try {
          let raw: ProviderEvent[], hadBackoff = false;
          try {
            raw = await adapter.poll(group.map(({ task }) => task.externalId!), {
              kinds: new Map(group.map(({ task, kind }) => [task.externalId!, kind])),
              onBackoff: (ms) => { hadBackoff = true; setGroupBackoff(groupKey, ms); },
              onEvent: async (event) => {
                seenExtIds.add(event.taskId);
                handledByCallback.add(eventKey(event));
                const normalized = lostAsFailed(adapter, [event], group, nowMs());
                await acceptBatch(normalized);
              },
              onTaskError: (extId, retryAfterMs) => {
                const hit = groupByExtId.get(extId);
                if (!hit) return;
                erroredTaskIds.add(hit.task.id);
                const dueAt = nowMs() + Math.max(0, retryAfterMs);
                if (dueAt > (taskDue.get(hit.task.id) ?? 0)) taskDue.set(hit.task.id, dueAt);
              },
              readSyncEvent: (id) => readMcpSyncEvent(deps.config, id),
              onActualProviderCredits: (extId, actual) => {
                const hit = groupByExtId.get(extId);
                if (hit) notePriceMismatch({ id: hit.task.generationId, userId: hit.userId, modelId: hit.modelId, provider: hit.provider, pricePerImage: hit.pricePerImage, count: hit.count }, hit.task, actual);
              },
            });
          } catch (error) {
            if (error instanceof ProviderPollError) {
              if (error.abortBatch) {
                setGroupBackoff(groupKey, error.retryAfterMs);
              } else {
                const dueAt = nowMs() + Math.max(0, error.retryAfterMs);
                for (const row of group) {
                  if (erroredTaskIds.has(row.task.id) || seenExtIds.has(row.task.externalId!)) continue;
                  if (dueAt > (taskDue.get(row.task.id) ?? 0)) taskDue.set(row.task.id, dueAt);
                }
              }
              return;
            }
            throw error;
          }
          for (const e of raw) seenExtIds.add(e.taskId);
          const remainingRaw = raw.filter((e) => !handledByCallback.has(eventKey(e)));
          const remaining = remainingRaw.length ? lostAsFailed(adapter, remainingRaw, group, nowMs()) : [];
          const polledAt = nowMs();
          for (const row of group) {
            if (erroredTaskIds.has(row.task.id)) continue;
            if (hadBackoff && !seenExtIds.has(row.task.externalId!)) continue;
            const interval = pollInterval(row, polledAt);
            if (interval !== null) {
              const dueAt = polledAt + interval;
              if (dueAt > (taskDue.get(row.task.id) ?? 0)) taskDue.set(row.task.id, dueAt);
            }
          }
          await acceptBatch(remaining);
        } finally {
          for (const row of group) pollingNow.delete(row.task.id);
        }
      }),
    );
    const failure = outcomes.find((r) => r.status === "rejected");
    if (failure) throw failure.reason;
  }

  async function pollPass(): Promise<void> {
    if (stopped) return;
    let pollFailed = false;
    try {
      if (await requeueTasklessSubmits(deps, nowMs() - SUBMIT_SETTLE_MS)) kick();
      if (await settleOrphanSubmits(deps, nowMs() - SUBMIT_SETTLE_MS, sendingNow)) kick();
      await expireOverdue();
      await verifySubmitting();
      try {
        await pollRunning();
      } catch (error) {
        pollFailed = true;
        throw error;
      }
      await closeFinishedTasks(deps, sourceOfTask);
    } finally {
      await scheduleNextPoll(pollFailed).catch(() => { if (!stopped) schedulePoll(poll.maxMs); });
    }
  }

  const pollable = () =>
    db.select({ id: generations.id, kind: generations.kind, status: generations.status, provider: generations.provider, keySetId: generations.keySetId, submittedAt: generations.submittedAt, deadlineAt: generations.deadlineAt })
      .from(generations)
      .where(or(and(inArray(generations.status, ["submitting", "running"]), ne(generations.provider, "local")), lateVideoWhere()));
  const hasPollable = async () => (await pollable()).length > 0 || (await runningTasks()).length > 0;
  const hasQueuedWork = async (): Promise<boolean> => {
    const [row] = await db
      .select({ id: generations.id })
      .from(generations)
      .where(and(eq(generations.status, "queued"), ne(generations.provider, "local"), gt(generations.deadlineAt, deps.clock.now())))
      .limit(1);
    return row !== undefined;
  };

  async function scheduleNextPoll(pollFailed = false): Promise<void> {
    if (stopped) return;
    const [rows, tasks] = await Promise.all([pollable(), runningTasks()]);
    if (!rows.length && !tasks.length) { pollAttempt = 0; return; }
    pollAttempt++;
    const at = nowMs();
    for (const [k, until] of pollBackoffUntil) if (until <= at) pollBackoffUntil.delete(k);
    const backoff = Math.min(poll.firstMs + poll.stepMs * pollAttempt, poll.maxMs);
    const withTasks = new Set(tasks.map(({ task }) => task.generationId)), waits: number[] = [];
    for (const row of rows) {
      if (row.provider === "local") {
        const left = row.deadlineAt.getTime() - at;
        waits.push(left > 0 ? left : poll.maxMs);
        continue;
      }
      if (row.status === "submitting" || !withTasks.has(row.id)) {
        const until = pollBackoffUntil.get(groupKeyOf(row.provider, row.keySetId));
        const groupWait = until !== undefined && until > at ? until - at : 0;
        const baseWait = adapterOf(row.provider, row.keySetId) ? backoff : poll.maxMs;
        waits.push(groupWait > 0 ? groupWait : baseWait);
      }
    }
    for (const { task, kind } of tasks) {
      if (acceptingVideos.has(task.id)) { waits.push(poll.videoFastMs); continue; }
      if (pollingNow.has(task.id)) { waits.push(kind === "video" ? poll.videoFastMs : backoff); continue; }
      const until = pollBackoffUntil.get(groupKeyOf(task.provider, task.keySetId));
      const groupWait = until !== undefined && until > at ? until - at : 0;
      if (task.externalId === null || !adapterOf(task.provider, task.keySetId)) {
        waits.push(Math.max(poll.maxMs, groupWait));
        continue;
      }
      const dueWait = taskDue.has(task.id)
        ? Math.max(0, taskDue.get(task.id)! - at)
        : groupWait > 0
          ? 0
          : kind === "video"
            ? Math.max(poll.maxMs, poll.videoFastMs)
            : backoff;
      waits.push(Math.max(dueWait, groupWait));
    }
    const deadlines = rows.flatMap((r) => (isFinal(r.status) ? [] : [Math.max(0, r.deadlineAt.getTime() - at)]));
    let minWait = waits.length ? Math.min(...waits) : backoff;
    if (pollFailed) minWait = Math.max(minWait, poll.maxMs);
    schedulePoll(deadlines.length ? Math.min(minWait, Math.max(poll.maxMs, Math.min(...deadlines))) : minWait);
  }

  const safetySweepMs = deps.safetySweepMs ?? (deps.timers ? 0 : SAFETY_SWEEP_MS);
  let safetyTimer: unknown = null;

  function scheduleSafetySweep(): void {
    if (stopped || leaving || safetySweepMs <= 0 || safetyTimer !== null) return;
    const run = () => {
      safetyTimer = null;
      if (stopped || leaving) return;
      track(
        expireOverdue()
          .then(async () => {
            if (!stopped && !leaving && (await hasQueuedWork())) {
              kick();
            }
            if (!stopped && !leaving && !pollSlot.scheduled && (await hasPollable())) {
              pollAttempt = 0;
              schedulePoll(poll.firstMs);
            }
          })
          .finally(() => {
            scheduleSafetySweep();
          }),
      );
    };
    if (deps.timers) {
      safetyTimer = deps.timers.setTimeout(run, safetySweepMs);
    } else {
      const handle = setTimeout(run, safetySweepMs);
      handle.unref();
      safetyTimer = handle;
    }
  }

  function cancelSafetySweep(): void {
    if (safetyTimer === null) return;
    if (deps.timers) deps.timers.clearTimeout(safetyTimer);
    else clearTimeout(safetyTimer as NodeJS.Timeout);
    safetyTimer = null;
  }

  function wake(): void {
    if (stopped) return;
    kick();
    track(
      Promise.all([pollable(), runningTasks()]).then(([rows, tasks]) => {
        if (stopped) return;
        if (!rows.length && !tasks.length) return;
        if (!pollSlot.scheduled) {
          pollAttempt = 0;
          schedulePoll(poll.firstMs);
          return;
        }
        const at = nowMs();
        for (const [k, until] of pollBackoffUntil) if (until <= at) pollBackoffUntil.delete(k);
        const withTasks = new Set(tasks.map(({ task }) => task.generationId));
        let soonest = Infinity;
        for (const row of rows) {
          if (row.provider === "local") {
            soonest = Math.min(soonest, Math.max(0, row.deadlineAt.getTime() - at));
            continue;
          }
          if (!isFinal(row.status)) {
            soonest = Math.min(soonest, Math.max(0, row.deadlineAt.getTime() - at));
          }
          if (row.status === "submitting" || (!isFinal(row.status) && !withTasks.has(row.id))) {
            const until = pollBackoffUntil.get(groupKeyOf(row.provider, row.keySetId));
            const groupWait = until !== undefined && until > at ? until - at : 0;
            const retryWait = Math.max(0, (notBefore.get(row.id) ?? 0) - at);
            const baseWait = adapterOf(row.provider, row.keySetId) ? poll.firstMs : poll.maxMs;
            soonest = Math.min(soonest, Math.max(groupWait > 0 ? groupWait : baseWait, retryWait));
          }
        }
        for (const { task, kind } of tasks) {
          if (acceptingVideos.has(task.id)) {
            soonest = Math.min(soonest, poll.videoFastMs);
            continue;
          }
          if (pollingNow.has(task.id)) continue;
          const until = pollBackoffUntil.get(groupKeyOf(task.provider, task.keySetId));
          const groupWait = until !== undefined && until > at ? until - at : 0;
          if (task.externalId === null || !adapterOf(task.provider, task.keySetId)) {
            soonest = Math.min(soonest, Math.max(poll.maxMs, groupWait));
            continue;
          }
          const dueWait = taskDue.has(task.id)
            ? Math.max(0, taskDue.get(task.id)! - at)
            : groupWait > 0
              ? 0
              : kind === "video"
                ? poll.videoFastMs
                : poll.firstMs;
          soonest = Math.min(soonest, Math.max(dueWait, groupWait));
        }
        if (soonest < Infinity) schedulePoll(soonest);
      }),
    );
  }

  async function recover(): Promise<void> {
    await requeueTasklessSubmits(deps, nowMs() - SUBMIT_SETTLE_MS);
    await settleOrphanSubmits(deps, nowMs() - SUBMIT_SETTLE_MS, sendingNow);
    await expireOverdue();
    await verifySubmitting();
    await closeFinishedTasks(deps, sourceOfTask);
    kick();
    if (await hasPollable()) { pollAttempt = 0; schedulePoll(poll.firstMs); }
  }

  async function allAccepted(holders: GenerationProvider[]): Promise<boolean> {
    for (const adapter of holders) {
      const finished = adapter.finishedTaskIds?.() ?? [];
      if (!finished.length) continue;
      const waiting = await db.select({ id: providerTasks.id }).from(providerTasks)
        .innerJoin(generations, eq(generations.id, providerTasks.generationId))
        .where(and(eq(providerTasks.provider, adapter.name), inArray(providerTasks.externalId, finished), eq(providerTasks.status, "running"), inArray(generations.status, ACTIVE_STATUSES)))
        .limit(1);
      if (waiting.length) return false;
    }
    return true;
  }

  async function settleHeld(): Promise<void> {
    const holders = loadedAdapters().filter((a) => Boolean(a.settle));
    if (!holders.length) return;
    const deadline = nowMs() + Math.max(0, deps.config.shutdownDrainMs - SETTLE_RESERVE_MS);
    const pause = (ms: number) => {
      let handle: unknown;
      return { done: new Promise<void>((r) => (handle = timers.setTimeout(r, Math.max(0, ms)))), cancel: () => timers.clearTimeout(handle) };
    };
    while (sendingNow.size > 0 && inFlight.size > 0) await Promise.all([...inFlight]);
    const limit = pause(deadline - nowMs());
    await Promise.race([Promise.all(holders.map((a) => a.settle!())), limit.done]);
    limit.cancel();
    for (;;) {
      const settled = await pollPass().then(() => allAccepted(holders)).catch((err) => { logError("generation.settle_failed", err, { module: "generation/jobs" }); return false; });
      if (settled || nowMs() >= deadline) return;
      await pause(Math.min(SETTLE_RETRY_MS, deadline - nowMs())).done;
    }
  }

  let stopListening = () => {};

  return {
    async start(): Promise<void> {
      stopped = false; leaving = false;
      const stopWork = deps.signals?.listen(GENERATION_WORK_CHANNEL, wake), stopReconnect = deps.signals?.onReconnect(wake);
      stopListening = () => { stopWork?.(); stopReconnect?.(); };
      const work = recover().catch(retryAfterFailure);
      track(work);
      scheduleSafetySweep();
      await work.catch(() => {});
    },
    kick,
    wake,
    async idle(): Promise<void> { while (inFlight.size > 0) await Promise.all([...inFlight]); },
    async stop(): Promise<void> {
      leaving = true; stopListening(); submitSlot.cancel(); cancelSafetySweep();
      await settleHeld();
      stopped = true; pollSlot.cancel(); cancelSafetySweep();
      while (inFlight.size > 0) await Promise.all([...inFlight]);
      announceWork(deps.signals);
    },
  };
}

export type GenerationJobs = ReturnType<typeof createGenerationJobs>;
