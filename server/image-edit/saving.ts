// Фоновая очередь «Сохранить» в «Редакторе» (аренда в edit_saves, до EDIT_SAVE_SLOTS на копию).
import { and, asc, eq, gt, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { failureMessage } from "@shared/failures";
import type { AreaMaskImages } from "@shared/photo-edit/masks";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import { withTransaction, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { editSaves, generationReferences, generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logError, logWarning } from "../error-log/index.ts";
import { saveResultImage } from "../files/index.ts";
import { dropUnreferencedFiles } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { prepareEdit, renderEdit, type EditAsk, type EditError, type EditPlan } from "./edit.ts";
import { EditImageError } from "./pixels.ts";
import { editGenerationValues, publishAfterCommit, type EditOrigin, type EditSource, type LoadedSource } from "./works.ts";

export const EDIT_LEASE_MS = 30_000;
export const EDIT_SWEEP_MS = 10_000;
export const EDIT_MAX_ATTEMPTS = 3;
export const EDIT_DEADLINE_MS = 10 * 60_000;
export const EDIT_SAVE_SLOTS = 2;
export const MAX_USER_EDIT_SAVES = 6;

type Claim = { generationId: string; attempt: number; deadline: Date };
type EditJob = { generationId: string; resultId: string; userId: string; loaded: LoadedSource; plan: EditPlan; areas: AreaMaskImages };
class EditGivenUp extends Error {}

const inFlight = new Set<Promise<unknown>>();
const track = (work: Promise<unknown>) => {
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work)).catch(() => undefined);
};
let busySlots = 0;
let stopping = false;
let sweep: ReturnType<typeof setInterval> | null = null;

const ownLease = (claim: Claim) => and(eq(editSaves.generationId, claim.generationId), eq(editSaves.attempts, claim.attempt));
const deleteOwnSave = (deps: AppDeps, claim: Claim) => deps.db.delete(editSaves).where(ownLease(claim));

export type AcceptEditError = EditError | { status: "error"; code: "too_many_saves"; message: string };

export async function acceptEdit(
  deps: AppDeps, userId: string, source: EditSource, ask: EditAsk, origin: EditOrigin,
): Promise<{ status: "ok"; generationId: string; resultId: string } | { status: "duplicate" } | AcceptEditError> {
  const prepared = await prepareEdit(deps, userId, source, ask);
  if ("status" in prepared) return prepared;
  const { loaded, plan } = prepared;
  const resultId = newId(), now = deps.clock.now();
  const values = editGenerationValues(userId, loaded, plan.work, origin, plan, now);
  const outcome = await withTransaction(deps.db, async (tx) => {
    // Отдельный advisory-lock на очередь сохранений пользователя (не конфликтует с active-works и generations).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`edit-saves:${userId}`}, 0))`);
    const [existing] = await tx
      .select({ id: generations.id })
      .from(generations)
      .where(and(eq(generations.userId, userId), eq(generations.clientId, origin.clientId)));
    if (existing) return "duplicate" as const;
    const [active] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(editSaves)
      .innerJoin(generations, eq(generations.id, editSaves.generationId))
      .where(eq(generations.userId, userId));
    if ((active?.count ?? 0) >= MAX_USER_EDIT_SAVES) return "limited" as const;
    await tx.insert(generations).values({ ...values, provider: "local", status: "running", submittedAt: now, deadlineAt: new Date(now.getTime() + EDIT_DEADLINE_MS) });
    await tx.insert(results).values({ id: resultId, generationId: values.id, userId, variantIndex: 0, kind: "image", status: "pending", width: plan.width, height: plan.height, createdAt: now });
    if (loaded.referenceId) await tx.insert(generationReferences).values({ generationId: values.id, referenceId: loaded.referenceId, role: "reference", position: 0 });
    await tx.insert(editSaves).values({ generationId: values.id, leaseUntil: now, attempts: 0, createdAt: now });
    publishAfterCommit(deps, tx, userId, [resultId]);
    return "ok" as const;
  });
  if (outcome === "duplicate") return { status: "duplicate" };
  if (outcome === "limited") {
    return { status: "error", code: "too_many_saves", message: "Слишком много сохранений в очереди. Дождитесь завершения текущих" };
  }
  return { status: "ok", generationId: values.id, resultId };
}

export function wakeEditSaves(deps: AppDeps): void {
  track(takeEditSaves(deps));
}

export async function takeEditSaves(deps: AppDeps): Promise<number> {
  let taken = 0;
  while (!stopping && busySlots < EDIT_SAVE_SLOTS) {
    busySlots += 1;
    let claim: Claim | null = null;
    try {
      claim = await claimEditSave(deps);
    } catch (error) {
      logError("image_edit.claim_failed", error, { module: "image-edit/saving" });
    }
    if (!claim) { busySlots -= 1; break; }
    taken += 1;
    const save = claim;
    track(
      runEditSave(deps, save)
        .catch((error: unknown) => logError("image_edit.save_crashed", error, { module: "image-edit/saving", generationId: save.generationId }))
        .finally(() => { busySlots -= 1; if (!stopping) wakeEditSaves(deps); }),
    );
  }
  return taken;
}

async function claimEditSave(deps: AppDeps): Promise<Claim | null> {
  const now = deps.clock.now();
  return withTransaction(deps.db, async (tx) => {
    // Единый порядок блокировок: сначала generations, затем edit_saves.
    const [row] = await tx
      .select({ generationId: generations.id })
      .from(generations)
      .innerJoin(editSaves, eq(editSaves.generationId, generations.id))
      .where(and(
        lte(editSaves.leaseUntil, now), eq(generations.status, "running"),
        lt(editSaves.attempts, EDIT_MAX_ATTEMPTS), or(eq(editSaves.attempts, 0), gt(generations.deadlineAt, now)),
      ))
      .orderBy(asc(editSaves.createdAt))
      .limit(1)
      .for("update", { of: generations, skipLocked: true });
    if (!row) return null;
    const [save] = await tx
      .select({ attempts: editSaves.attempts, leaseUntil: editSaves.leaseUntil })
      .from(editSaves)
      .where(eq(editSaves.generationId, row.generationId))
      .for("update", { skipLocked: true });
    if (!save || save.leaseUntil > now || save.attempts >= EDIT_MAX_ATTEMPTS) return null;
    const deadline = new Date(now.getTime() + EDIT_DEADLINE_MS);
    const [taken] = await tx
      .update(editSaves)
      .set({ leaseUntil: new Date(now.getTime() + EDIT_LEASE_MS), attempts: sql`${editSaves.attempts} + 1` })
      .where(eq(editSaves.generationId, row.generationId))
      .returning({ attempts: editSaves.attempts });
    await tx.update(generations).set({ deadlineAt: deadline }).where(eq(generations.id, row.generationId));
    return { generationId: row.generationId, attempt: taken!.attempts, deadline };
  });
}

function keepLease(deps: AppDeps, claim: Claim) {
  let renewing: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    const now = deps.clock.now();
    if (now >= claim.deadline) return clearInterval(timer);
    renewing = deps.db
      .update(editSaves)
      .set({ leaseUntil: new Date(now.getTime() + EDIT_LEASE_MS) })
      .where(ownLease(claim))
      .catch((error: unknown) => logWarning("image_edit.lease_not_renewed", error, { module: "image-edit/saving", generationId: claim.generationId }));
  }, EDIT_LEASE_MS / 3);
  timer.unref();
  return { stop: async () => { clearInterval(timer); await renewing; } };
}

async function runEditSave(deps: AppDeps, claim: Claim): Promise<void> {
  const { generationId } = claim;
  const lease = keepLease(deps, claim);
  try {
    const job = await reloadEdit(deps, generationId);
    if (!job) { await deleteOwnSave(deps, claim); return; }
    let file: Buffer;
    try {
      file = await renderEdit(job.loaded.data, job.plan, job.areas);
    } catch (error) {
      if (error instanceof EditImageError) throw new EditGivenUp(error.message);
      throw error;
    }
    await finishEdit(deps, claim, job, file);
  } catch (error) {
    await lease.stop();
    if (error instanceof EditGivenUp) { await giveUp(deps, claim, "invalid_request", error.message); return; }
    logError("image_edit.save_failed", error, { module: "image-edit/saving", generationId });
    await deps.db.update(editSaves).set({ leaseUntil: deps.clock.now() }).where(ownLease(claim));
  } finally {
    await lease.stop();
  }
}

async function reloadEdit(deps: AppDeps, generationId: string): Promise<EditJob | null> {
  const [row] = await deps.db
    .select({ generation: generations, resultId: results.id, referenceId: generationReferences.referenceId })
    .from(generations)
    .innerJoin(results, eq(results.generationId, generations.id))
    .leftJoin(generationReferences, eq(generationReferences.generationId, generations.id))
    .where(and(eq(generations.id, generationId), eq(generations.status, "running")));
  if (!row) return null;
  const { generation } = row;
  const source: EditSource | null = generation.sourceResultId ? { resultId: generation.sourceResultId } : row.referenceId ? { referenceId: row.referenceId } : null;
  if (!source) throw new EditGivenUp("у правки нет исходной картинки");
  const params = generation.params.kind === "image" ? generation.params : null;
  const ask: EditAsk = {
    ...(params?.crop ? { frame: params.crop } : {}),
    ...(params?.recipe ? { recipe: params.recipe as EditRecipe } : params?.color ? { color: params.color } : {}),
  };
  const prepared = await prepareEdit(deps, generation.userId, source, ask, { includeDeleted: true });
  if ("status" in prepared) throw new EditGivenUp(prepared.message);
  return { generationId, resultId: row.resultId, userId: generation.userId, ...prepared };
}

type LocalEditGen = {
  id: string;
  provider: (typeof generations.$inferSelect)["provider"];
  kind: (typeof generations.$inferSelect)["kind"];
  userId: string;
  modelId: string;
  providerTaskId: string;
};

async function failLocalEditInTx(
  deps: AppDeps,
  tx: Tx,
  gen: LocalEditGen,
  code: "invalid_request" | "timeout" | "unknown",
  message: string,
  now: Date,
  deleteSaveWhere: SQL | undefined,
): Promise<void> {
  logWarning("generation.failed", `${code}: ${message}`, {
    module: "image-edit/saving", generationId: gen.id, userId: gen.userId, model: gen.modelId, provider: gen.provider, credits: 0,
    details: { code, taskId: gen.providerTaskId },
  });
  const failed = await tx
    .update(results)
    .set({ status: "failed", failureCode: code })
    .where(and(eq(results.generationId, gen.id), eq(results.status, "pending")))
    .returning({ id: results.id });
  await tx
    .update(generations)
    .set({ status: "failed", completedAt: now, errorCode: code, errorMessage: message })
    .where(eq(generations.id, gen.id));
  await tx.delete(editSaves).where(deleteSaveWhere);
  if (failed.length) publishAfterCommit(deps, tx, gen.userId, failed.map((r) => r.id));
  tx.afterCommit(() =>
    deps.bus.publish(gen.userId, {
      type: "generation",
      data: { id: gen.id, status: "failed", refunded: 0, error: { code, message: failureMessage(code, gen.kind) } },
    }),
  );
}

async function finishEdit(deps: AppDeps, claim: Claim, job: EditJob, file: Buffer): Promise<void> {
  const { generationId, resultId, userId } = job;
  const saved = await saveResultImage(deps.config, { userId, resultId, fileId: newId(), data: file, referenced: referencedIn(deps.db) });
  let finished = false;
  try {
    finished = await withTransaction(deps.db, async (tx) => {
      const [row] = await tx.select({ status: generations.status }).from(generations).where(eq(generations.id, generationId)).for("update");
      const [save] = await tx.select({ attempts: editSaves.attempts }).from(editSaves).where(eq(editSaves.generationId, generationId)).for("update");
      if (!save || save.attempts !== claim.attempt) return false;
      if (row?.status !== "running") {
        await tx.delete(editSaves).where(ownLease(claim));
        return false;
      }
      const now = deps.clock.now();
      await tx.update(results).set({ status: "ready", ...saved, readyAt: now }).where(and(eq(results.id, resultId), eq(results.status, "pending")));
      await tx.update(generations).set({ status: "completed", completedAt: now }).where(eq(generations.id, generationId));
      await tx.delete(editSaves).where(ownLease(claim));
      publishAfterCommit(deps, tx, userId, [resultId]);
      tx.afterCommit(() => deps.bus.publish(userId, { type: "generation", data: { id: generationId, status: "completed", refunded: 0, error: null } }));
      return true;
    });
  } finally {
    if (!finished) {
      await dropUnreferencedFiles(
        deps.config, [saved.originalKey, saved.previewKey, saved.middleKey, saved.thumbKey],
        async () => (await deps.db.select({ id: results.id }).from(results).where(and(eq(results.id, resultId), eq(results.originalKey, saved.originalKey)))).length > 0,
        "image-edit/saving",
      );
    }
  }
}

async function giveUp(deps: AppDeps, claim: Claim, code: "invalid_request" | "timeout" | "unknown", message: string): Promise<void> {
  await withTransaction(deps.db, async (tx) => {
    const [gen] = await tx
      .select({
        id: generations.id,
        status: generations.status,
        provider: generations.provider,
        kind: generations.kind,
        userId: generations.userId,
        modelId: generations.modelId,
        providerTaskId: generations.providerTaskId,
      })
      .from(generations)
      .where(eq(generations.id, claim.generationId))
      .for("update");
    const [save] = await tx
      .select({ attempts: editSaves.attempts })
      .from(editSaves)
      .where(eq(editSaves.generationId, claim.generationId))
      .for("update");
    if (!save || save.attempts !== claim.attempt) return;
    if (!gen || gen.status !== "running" || gen.provider !== "local") {
      await tx.delete(editSaves).where(ownLease(claim));
      return;
    }
    await failLocalEditInTx(deps, tx, gen, code, message, deps.clock.now(), ownLease(claim));
  });
}

async function closeHopelessSaves(deps: AppDeps): Promise<void> {
  const now = deps.clock.now();
  const hopeless = await deps.db
    .select({ generationId: editSaves.generationId })
    .from(editSaves)
    .innerJoin(generations, eq(generations.id, editSaves.generationId))
    .where(and(
      lte(editSaves.leaseUntil, now),
      or(ne(generations.status, "running"), sql`${editSaves.attempts} >= ${EDIT_MAX_ATTEMPTS}`, and(gt(editSaves.attempts, 0), lte(generations.deadlineAt, now))),
    ));
  for (const row of hopeless) {
    try {
      await withTransaction(deps.db, async (tx) => {
        const checkNow = deps.clock.now();
        // Единый порядок блокировок: сначала generations, затем edit_saves.
        const [gen] = await tx
          .select({
            id: generations.id,
            status: generations.status,
            provider: generations.provider,
            kind: generations.kind,
            userId: generations.userId,
            modelId: generations.modelId,
            providerTaskId: generations.providerTaskId,
            deadlineAt: generations.deadlineAt,
          })
          .from(generations)
          .where(eq(generations.id, row.generationId))
          .for("update", { skipLocked: true });
        if (!gen) return;
        const [save] = await tx
          .select({
            attempts: editSaves.attempts,
            leaseUntil: editSaves.leaseUntil,
          })
          .from(editSaves)
          .where(eq(editSaves.generationId, row.generationId))
          .for("update", { skipLocked: true });
        if (!save) return;
        if (gen.status !== "running") {
          await tx.delete(editSaves).where(eq(editSaves.generationId, gen.id));
          return;
        }
        if (gen.provider !== "local" || save.leaseUntil > checkNow) return;
        const overdue = save.attempts > 0 && gen.deadlineAt <= checkNow;
        const exhausted = save.attempts >= EDIT_MAX_ATTEMPTS;
        if (!overdue && !exhausted) return;
        const code = overdue ? "timeout" : "unknown";
        const message = overdue ? "сохранение правки не уложилось в срок" : `сохранение правки не удалось за ${save.attempts} попытки`;
        await failLocalEditInTx(deps, tx, gen, code, message, checkNow, eq(editSaves.generationId, gen.id));
      });
    } catch (error) {
      logError("image_edit.resume_failed", error, { module: "image-edit/saving", generationId: row.generationId });
    }
  }
}

export async function resumeEditSaves(deps: AppDeps): Promise<number> {
  await closeHopelessSaves(deps);
  return takeEditSaves(deps);
}

export function startEditSaves(deps: AppDeps): void {
  stopping = false;
  const pass = () => track(resumeEditSaves(deps).catch((error: unknown) => logError("image_edit.sweep_failed", error, { module: "image-edit/saving" })));
  pass();
  sweep = setInterval(pass, EDIT_SWEEP_MS);
  sweep.unref();
}

export async function stopEditSaves(): Promise<void> {
  stopping = true;
  if (sweep) clearInterval(sweep);
  sweep = null;
  await editSavesSettled();
}

export async function editSavesSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
