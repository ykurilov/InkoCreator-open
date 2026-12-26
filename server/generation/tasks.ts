import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { withTransaction } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { generations, providerTasks, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logWarning } from "../error-log/index.ts";
import type { EventSource, FailureCode, GenerationProvider, ProviderName } from "../providers/types.ts";
import { failGeneration } from "./accept.ts";
import { deleteMcpSyncEvent, isMcpSyncTaskId } from "./mcp-sync.ts";
import { canArriveLate, isFinal } from "./state.ts";

export type ProviderTask = typeof providerTasks.$inferSelect;
export type TaskStatus = ProviderTask["status"];
export const ACTIVE_TASK_STATUSES = ["queued", "submitting", "running"] as const satisfies TaskStatus[];

type GenerationRow = typeof generations.$inferSelect;

export async function claimTasks(deps: AppDeps, generation: GenerationRow, adapter: GenerationProvider): Promise<ProviderTask[]> {
  let variants: (number | null)[];
  if (adapter.variantsPerTask === "all") {
    variants = [null];
  } else {
    const settled = await deps.db.select({ variantIndex: results.variantIndex }).from(results).where(and(eq(results.generationId, generation.id), sql`${results.status} <> 'pending'`));
    const done = new Set(settled.map((r) => r.variantIndex));
    variants = Array.from({ length: generation.count }, (_, i) => i).filter((i) => !done.has(i));
  }
  if (variants.length === 0) return [];
  const [att] = await deps.db
    .select({ attempt: sql<number | null>`max(${providerTasks.attempt})` })
    .from(providerTasks)
    .where(and(eq(providerTasks.generationId, generation.id), eq(providerTasks.provider, adapter.name)));
  const attempt = Number(att?.attempt ?? 1);
  await deps.db
    .insert(providerTasks)
    .values(
      variants.map((variantIndex) => {
        const key = adapter.taskKey({ generationId: generation.id, providerTaskId: generation.providerTaskId, variantIndex, attempt });
        return { id: newId(), generationId: generation.id, provider: adapter.name, keySetId: generation.keySetId, attempt, variantIndex, idempotencyKey: key, externalId: adapter.taskIds === "ours" ? key : null };
      }),
    )
    .onConflictDoNothing();
  return deps.db
    .update(providerTasks)
    .set({ status: "submitting", submittedAt: deps.clock.now() })
    .where(and(eq(providerTasks.generationId, generation.id), eq(providerTasks.provider, adapter.name), eq(providerTasks.attempt, attempt), inArray(providerTasks.status, ["queued", "submitting"])))
    .returning();
}

export async function setTaskStatus(
  deps: AppDeps,
  taskId: string,
  patch: { status: TaskStatus; externalId?: string | null; errorCode?: string; idempotencyKey?: string },
  from: TaskStatus[] = [...ACTIVE_TASK_STATUSES],
): Promise<void> {
  await deps.db
    .update(providerTasks)
    .set({
      status: patch.status,
      ...(patch.externalId !== undefined ? { externalId: patch.externalId } : {}),
      ...(patch.errorCode ? { errorCode: patch.errorCode } : {}),
      ...(patch.idempotencyKey ? { idempotencyKey: patch.idempotencyKey } : {}),
      ...(patch.status === "completed" || patch.status === "failed" ? { completedAt: deps.clock.now() } : {}),
    })
    .where(and(eq(providerTasks.id, taskId), inArray(providerTasks.status, from)));
}

export function renewedKey(key: string): string {
  const m = /^(.*):r(\d+)$/.exec(key);
  return m ? `${m[1]}:r${Number(m[2]) + 1}` : `${key}:r1`;
}

export async function otherAttemptInFlight(deps: AppDeps, task: ProviderTask): Promise<boolean> {
  const [other] = await deps.db
    .select({ id: providerTasks.id })
    .from(providerTasks)
    .where(and(eq(providerTasks.generationId, task.generationId), eq(providerTasks.provider, task.provider), sql`${providerTasks.attempt} <> ${task.attempt}`, inArray(providerTasks.status, ["submitting", "running"])))
    .limit(1);
  return other !== undefined;
}

export async function pendingVariantCount(deps: AppDeps, generationId: string): Promise<number> {
  return (await deps.db.select({ id: results.id }).from(results).where(and(eq(results.generationId, generationId), eq(results.status, "pending")))).length;
}

export async function taskByExternalId(deps: AppDeps, provider: ProviderName, externalId: string): Promise<ProviderTask | undefined> {
  return (await deps.db.select().from(providerTasks).where(and(eq(providerTasks.provider, provider), eq(providerTasks.externalId, externalId))))[0];
}

export async function settleSubmitted(deps: AppDeps, generationId: string, retryAfterAt?: Date): Promise<"queued" | "running" | "submitting" | "closed"> {
  const rows = await deps.db
    .select({ status: providerTasks.status, errorCode: providerTasks.errorCode })
    .from(providerTasks)
    .where(eq(providerTasks.generationId, generationId));
  if (rows.some((r) => r.status === "submitting")) return "submitting";
  if (rows.some((r) => r.status === "queued")) {
    const retryAtIso = retryAfterAt?.toISOString();
    await deps.db
      .update(generations)
      .set({
        status: "queued",
        ...(retryAtIso ? { params: sql`jsonb_set(${generations.params}, '{retryAfterAt}', to_jsonb(${retryAtIso}::text), true)` } : {}),
      })
      .where(and(eq(generations.id, generationId), eq(generations.status, "submitting")));
    return "queued";
  }
  if (rows.some((r) => r.status === "running")) {
    await deps.db.update(generations).set({ status: "running" }).where(and(eq(generations.id, generationId), eq(generations.status, "submitting")));
    return "running";
  }
  const errorCode = (rows.find((r) => r.status === "failed" && r.errorCode)?.errorCode ?? "provider_unavailable") as FailureCode;
  await failGeneration(deps, generationId, errorCode, "Задачи генерации завершились без результата", { onlyStatuses: ["submitting"] });
  return "closed";
}

export async function markTaskKnown(deps: AppDeps, task: ProviderTask | undefined, generationId: string): Promise<void> {
  if (task) await setTaskStatus(deps, task.id, { status: "running" }, ["queued", "submitting"]);
  const [pending] = await deps.db
    .select({ id: providerTasks.id })
    .from(providerTasks)
    .where(and(eq(providerTasks.generationId, generationId), inArray(providerTasks.status, ["queued", "submitting"])))
    .limit(1);
  if (!pending) await deps.db.update(generations).set({ status: "running" }).where(and(eq(generations.id, generationId), eq(generations.status, "submitting")));
}

export async function requeueTasklessSubmits(deps: AppDeps, settledBefore: number): Promise<boolean> {
  const requeued = await deps.db.execute(sql`
    UPDATE generations g SET status = 'queued'
    WHERE g.status = 'submitting' AND g.provider = 'elevenlabs' AND g.submitted_at < ${new Date(settledBefore)}
      AND NOT EXISTS (SELECT 1 FROM provider_tasks t WHERE t.generation_id = g.id)
    RETURNING g.id`);
  return requeued.rows.length > 0;
}

export async function settleOrphanSubmits(deps: AppDeps, settledBefore: number, excludeIds?: ReadonlySet<string>): Promise<boolean> {
  const stuck = await deps.db
    .select({ id: generations.id })
    .from(generations)
    .where(
      and(
        eq(generations.status, "submitting"),
        lte(generations.submittedAt, new Date(settledBefore)),
        sql`EXISTS (SELECT 1 FROM provider_tasks t WHERE t.generation_id = ${generations.id})`,
        sql`NOT EXISTS (SELECT 1 FROM provider_tasks t WHERE t.generation_id = ${generations.id} AND t.status = 'submitting')`,
      ),
    );
  let requeued = false;
  for (const { id } of stuck) {
    if (excludeIds?.has(id)) continue;
    if ((await settleSubmitted(deps, id)) === "queued") requeued = true;
  }
  return requeued;
}

export async function closeFinishedTasks(
  deps: AppDeps,
  sources: Partial<Record<ProviderName | "local", Pick<EventSource, "release">>> | ((task: ProviderTask) => Pick<EventSource, "release"> | undefined),
  generationIds?: string[],
): Promise<void> {
  const open = await deps.db
    .select({ task: providerTasks, status: generations.status, lateWatchUntil: generations.lateWatchUntil })
    .from(providerTasks)
    .innerJoin(generations, eq(generations.id, providerTasks.generationId))
    .where(and(inArray(providerTasks.status, ACTIVE_TASK_STATUSES), generationIds ? inArray(providerTasks.generationId, generationIds) : undefined));
  const candidates = open.filter(({ task, status }) => isFinal(status) || task.variantIndex !== null);
  if (candidates.length === 0) return;

  const variants = await deps.db
    .select({ generationId: results.generationId, variantIndex: results.variantIndex, status: results.status, failureCode: results.failureCode, deletedAt: results.deletedAt, providerCostUsd: results.providerCostUsd })
    .from(results)
    .where(inArray(results.generationId, [...new Set(candidates.map(({ task }) => task.generationId))]));
  const now = deps.clock.now();
  for (const { task, lateWatchUntil } of candidates) {
    const covered = variants.filter((v) => v.generationId === task.generationId && (task.variantIndex === null || v.variantIndex === task.variantIndex));
    if (covered.length === 0 || covered.some((v) => v.status === "pending" || canArriveLate(v, lateWatchUntil, now))) continue;
    const ready = covered.filter((v) => v.status === "ready");
    const costs = ready.flatMap((v) => (v.providerCostUsd === null ? [] : [Number(v.providerCostUsd)]));
    const [closed] = await deps.db
      .update(providerTasks)
      .set({
        status: ready.length > 0 ? "completed" : "failed",
        completedAt: now,
        costUsd: costs.length > 0 ? costs.reduce((s, c) => s + c, 0).toFixed(6) : null,
        ...(ready.length === 0 && task.errorCode === null ? { errorCode: covered.find((v) => v.failureCode)?.failureCode ?? null } : {}),
      })
      .where(and(eq(providerTasks.id, task.id), inArray(providerTasks.status, ACTIVE_TASK_STATUSES)))
      .returning();
    const release = (typeof sources === "function" ? sources(task) : task.provider === "elevenlabs" || task.provider === "local" ? sources[task.provider] : undefined)?.release;
    if (closed && closed.externalId && release && (closed.status === "completed" || isMcpSyncTaskId(closed.externalId))) {
      (deps.background ?? ((w) => void w))(releaseTask(deps, closed, release));
    } else if (closed && isMcpSyncTaskId(closed.externalId)) {
      (deps.background ?? ((w) => void w))(deleteMcpSyncEvent(deps.config, closed.externalId));
    }
  }
}

async function releaseTask(deps: AppDeps, task: ProviderTask, release: NonNullable<EventSource["release"]>): Promise<void> {
  try {
    const released = await release(task.externalId!);
    if (task.status === "completed" && task.costUsd === null && released && released.costUsd !== null) {
      const costUsd = released.costUsd.toFixed(6);
      await deps.db.update(providerTasks).set({ costUsd }).where(and(eq(providerTasks.id, task.id), isNull(providerTasks.costUsd)));
      if (task.variantIndex !== null) {
        await withTransaction(deps.db, async (tx) => {
          const [gen] = await tx.select({ status: generations.status }).from(generations).where(eq(generations.id, task.generationId)).for("update");
          if (!gen) return;
          await tx.update(results).set({ providerCostUsd: costUsd }).where(and(eq(results.generationId, task.generationId), eq(results.variantIndex, task.variantIndex!), eq(results.status, "ready"), isNull(results.providerCostUsd)));
          if (isFinal(gen.status)) {
            await tx.execute(sql`UPDATE generations SET provider_cost_usd = (SELECT round(sum(r.provider_cost_usd), 6) FROM results r WHERE r.generation_id = ${task.generationId} AND r.status = 'ready' AND r.provider_cost_usd IS NOT NULL) WHERE id = ${task.generationId}`);
          }
        });
      }
    }
  } catch (error) {
    logWarning("generation.task_release_failed", error, { module: "generation/tasks", generationId: task.generationId, details: { taskId: task.externalId } });
  } finally {
    if (isMcpSyncTaskId(task.externalId)) await deleteMcpSyncEvent(deps.config, task.externalId);
  }
}
