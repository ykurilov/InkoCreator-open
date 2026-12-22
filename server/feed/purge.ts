// Окончательное удаление просроченных удалённых работ и старых видеофайлов.
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import { generationReferences, generations, references as referencesTable, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logError } from "../error-log/index.ts";
import { deleteFiles, hasJpegCopy, jpegCopyKey } from "../files/index.ts";
import { fileKeysReferenced } from "../files/referenced.ts";
import type { JobTimers } from "../generation/index.ts";
import * as references from "../references/index.ts";
import { madeInStudio } from "../shares/origin.ts";
import { feedItemsByIds } from "./items.ts";

export const PURGE_FIRST_DELAY_MS = 60_000;
export const PURGE_INTERVAL_MS = 24 * 60 * 60_000;
const PURGE_BATCH = 100;
const DAY_MS = 24 * 60 * 60_000;
const readyTimestamp = sql`coalesce(${results.readyAt}, ${results.createdAt})`;

export const purgeCutoff = (deps: Pick<AppDeps, "config" | "clock">) => new Date(deps.clock.now().getTime() - deps.config.deletedResultsRetentionDays * DAY_MS);
export const videoExpirationCutoff = (deps: Pick<AppDeps, "config" | "clock">) => new Date(deps.clock.now().getTime() - deps.config.videoRetentionDays * DAY_MS);

const resultFiles = (row: typeof results.$inferSelect) => [
  ...[row.originalKey, row.previewKey, row.middleKey, row.thumbKey, row.clipKey, row.lastFrameKey].filter((k): k is string => k !== null),
  ...(row.originalKey && hasJpegCopy(row.originalKey) ? [jpegCopyKey(row.originalKey)] : []),
];

async function isFileKeyReferencedOutsideResult(db: Db | Tx, key: string, excludeResultId: string): Promise<boolean> {
  const { rows } = await db.execute<{ used: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM results WHERE id <> ${excludeResultId} AND (original_key = ${key} OR preview_key = ${key} OR middle_key = ${key} OR thumb_key = ${key} OR clip_key = ${key} OR last_frame_key = ${key}))
      OR EXISTS (SELECT 1 FROM "references" WHERE file_key = ${key} OR thumb_key = ${key})
      OR EXISTS (SELECT 1 FROM image_masks WHERE source_key = ${key} OR file_key = ${key})
    ) AS used
  `);
  return Boolean(rows[0]?.used);
}

async function deleteFilesSequentially(config: AppDeps["config"], keys: string[]): Promise<string[]> {
  for (let i = 0; i < keys.length; i++) {
    const left = await deleteFiles(config, [keys[i]!]);
    if (left.length > 0) return keys.slice(i);
  }
  return [];
}

async function sweepBatches(
  deps: AppDeps,
  condition: SQL,
  processOne: (id: string) => Promise<boolean>,
  errorCode: string,
  shouldStop: () => boolean,
): Promise<number> {
  let done = 0;
  let after: string | undefined;
  const skipped: string[] = [];
  while (!shouldStop()) {
    const batch = await deps.db
      .select({ id: results.id })
      .from(results)
      .where(and(condition, after ? gt(results.id, after) : undefined))
      .orderBy(asc(results.id))
      .limit(PURGE_BATCH);
    for (const { id } of batch) {
      if (shouldStop()) break;
      try {
        if (await processOne(id)) done++;
        else skipped.push(id);
      } catch (error) {
        logError(errorCode, error, { module: "feed/purge", details: { resultId: id } });
      }
    }
    if (batch.length < PURGE_BATCH) break;
    after = batch[batch.length - 1]!.id;
  }
  // Один быстрый повтор для строк, пропущенных через SKIP LOCKED: если блокировка уже снята, подбираем сразу без ожидания следующего суточного прохода.
  for (const id of skipped) {
    if (shouldStop()) break;
    try {
      if (await processOne(id)) done++;
    } catch (error) {
      logError(errorCode, error, { module: "feed/purge", details: { resultId: id } });
    }
  }
  return done;
}

async function purgeOne(deps: AppDeps, id: string, cutoff: Date): Promise<boolean> {
  const [meta] = await deps.db
    .select({ generationId: results.generationId })
    .from(results)
    .where(and(eq(results.id, id), lt(results.deletedAt, cutoff)));
  if (!meta) return false;
  return withTransaction(deps.db, async (tx) => {
    // Порядок блокировок как в accept.ts: сначала generations, затем results (SKIP LOCKED исключает дедлок и ожидание).
    const [gen] = await tx
      .select({ id: generations.id, maskKey: sql<string | null>`${generations.params} #>> '{edit,maskKey}'` })
      .from(generations)
      .where(eq(generations.id, meta.generationId))
      .for("update", { skipLocked: true });
    if (!gen) return false;
    const [row] = await tx
      .select()
      .from(results)
      .where(and(eq(results.id, id), eq(results.generationId, gen.id), lt(results.deletedAt, cutoff)))
      .for("update", { skipLocked: true });
    if (!row) return false;
    const [directChildren, refChildren] = await Promise.all([
      tx
        .select({ generationId: generations.id, resultId: results.id })
        .from(generations)
        .innerJoin(results, eq(results.generationId, generations.id))
        .where(eq(generations.sourceResultId, id)),
      tx
        .select({ generationId: generations.id, resultId: results.id })
        .from(generationReferences)
        .innerJoin(referencesTable, eq(referencesTable.id, generationReferences.referenceId))
        .innerJoin(generations, eq(generations.id, generationReferences.generationId))
        .innerJoin(results, eq(results.generationId, generations.id))
        .where(eq(referencesTable.resultId, id)),
    ]);
    const childByGen = new Map<string, string>();
    for (const child of [...directChildren, ...refChildren]) {
      if (child.resultId !== id && !childByGen.has(child.generationId)) childByGen.set(child.generationId, child.resultId);
    }
    if (childByGen.size > 0) {
      const memo = new Map<string, boolean | "visiting">();
      const studioChildGenIds: string[] = [];
      for (const [genId, childResultId] of childByGen) {
        if (await madeInStudio(tx, childResultId, 0, memo)) studioChildGenIds.push(genId);
      }
      if (studioChildGenIds.length > 0) {
        studioChildGenIds.sort();
        // Явная блокировка в детерминированном порядке id, чтобы исключить дедлок при параллельном UPDATE пересекающихся дочерних генераций.
        await tx
          .select({ id: generations.id })
          .from(generations)
          .where(inArray(generations.id, studioChildGenIds))
          .orderBy(asc(generations.id))
          .for("update");
        await tx
          .update(generations)
          .set({ params: sql`jsonb_set(${generations.params}, '{studioOrigin}', 'true'::jsonb, true)` })
          .where(inArray(generations.id, studioChildGenIds));
      }
    }
    const files = await references.releaseResultReferences(tx, deps, row);
    await tx.delete(results).where(eq(results.id, id));
    let orphanMaskKey: string | null = null;
    if (gen.maskKey) {
      const [remaining] = await tx.select({ id: results.id }).from(results).where(eq(results.generationId, row.generationId)).limit(1);
      if (!remaining) {
        await tx
          .update(generations)
          .set({ params: sql`${generations.params} #- '{edit,maskKey}'` })
          .where(eq(generations.id, row.generationId));
        orphanMaskKey = gen.maskKey;
      }
    }
    tx.afterCommit(async () => {
      const extraFiles = [...files];
      if (orphanMaskKey && !(await fileKeysReferenced(deps.db, [orphanMaskKey]))) {
        extraFiles.push(orphanMaskKey);
      }
      const left = await deleteFiles(deps.config, [...resultFiles(row), ...extraFiles]);
      if (left.length > 0) logError("feed.purge_files_left", `работа ${id} стёрта, файлы не удалились: ${left.join(", ")}`, { module: "feed/purge", userId: row.userId });
    });
    return true;
  });
}

export function purgeDeletedResults(deps: AppDeps, shouldStop: () => boolean = () => false): Promise<number> {
  const cutoff = purgeCutoff(deps);
  return sweepBatches(deps, lt(results.deletedAt, cutoff), (id) => purgeOne(deps, id, cutoff), "feed.purge_failed", shouldStop);
}

const expiredVideoWhere = (cutoff: Date) =>
  and(eq(results.kind, "video"), eq(results.status, "ready"), isNotNull(results.originalKey), isNull(results.fileExpiredAt), lt(readyTimestamp, cutoff))!;

async function expireOneVideo(deps: AppDeps, id: string, cutoff: Date): Promise<boolean> {
  const [candidate] = await deps.db.select().from(results).where(and(eq(results.id, id), expiredVideoWhere(cutoff)));
  if (!candidate) return false;
  // Удаляем файлы ДО обнуления ключей в БД (и вне транзакции БД), чтобы при сбое диска или рестарте
  // строка осталась в выборке expiredVideoWhere и следующий проход гарантированно дочистил остаток.
  // Порядок clipKey → originalKey: при сбое удаления клипа оригинал остаётся целым.
  const keysToRemove = [...new Set([candidate.clipKey, candidate.originalKey].filter((k): k is string => k !== null))];
  const unreferenced: string[] = [];
  for (const key of keysToRemove) {
    if (!(await isFileKeyReferencedOutsideResult(deps.db, key, id))) unreferenced.push(key);
  }
  if (unreferenced.length > 0) {
    const left = await deleteFilesSequentially(deps.config, unreferenced);
    if (left.length > 0) {
      logError("feed.video_expire_files_left", `видеофайл ${id} просрочен, файлы не удалились — повтор на следующем проходе: ${left.join(", ")}`, { module: "feed/purge", userId: candidate.userId });
      return false;
    }
  }
  return withTransaction(deps.db, async (tx) => {
    const [row] = await tx.select().from(results).where(and(eq(results.id, id), expiredVideoWhere(cutoff))).for("update", { skipLocked: true });
    if (!row || row.originalKey !== candidate.originalKey || row.clipKey !== candidate.clipKey) return false;
    await tx.update(results).set({ originalKey: null, clipKey: null, fileExpiredAt: deps.clock.now() }).where(eq(results.id, id));
    tx.afterCommit(async () => {
      if (row.deletedAt === null) {
        for (const item of await feedItemsByIds(deps, [id])) deps.bus.publish(row.userId, { type: "result", data: item });
      }
    });
    return true;
  });
}

export async function expireOldVideos(deps: AppDeps, shouldStop: () => boolean = () => false): Promise<number> {
  if (deps.config.videoRetentionDays === 0) return 0;
  const cutoff = videoExpirationCutoff(deps);
  return sweepBatches(deps, expiredVideoWhere(cutoff), (id) => expireOneVideo(deps, id, cutoff), "feed.video_expire_failed", shouldStop);
}

const realTimers: JobTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export function createDeletedResultsPurge(deps: AppDeps & { timers?: JobTimers }) {
  const timers = deps.timers ?? realTimers;
  let stopped = true, handle: unknown = null, running: Promise<void> | null = null;

  const schedule = (ms: number) => {
    handle = timers.setTimeout(() => { handle = null; running = pass().finally(() => (running = null)); }, ms);
  };

  async function pass(): Promise<void> {
    try {
      const purged = await purgeDeletedResults(deps, () => stopped);
      if (purged > 0) console.log(`уборка удалённых: стёрто работ — ${purged}`);
    } catch (error) {
      logError("feed.purge_pass_failed", error, { module: "feed/purge" });
    }
    if (!stopped) {
      try {
        const expired = await expireOldVideos(deps, () => stopped);
        if (expired > 0) console.log(`уборка старых видео: удалено файлов — ${expired}`);
      } catch (error) {
        logError("feed.video_expire_pass_failed", error, { module: "feed/purge" });
      }
    }
    if (!stopped) schedule(PURGE_INTERVAL_MS);
  }

  return {
    start(): void { stopped = false; schedule(PURGE_FIRST_DELAY_MS); },
    async idle(): Promise<void> { while (running) await running; },
    async stop(): Promise<void> {
      stopped = true;
      if (handle !== null) timers.clearTimeout(handle);
      handle = null;
      while (running) await running;
    },
  };
}

export type DeletedResultsPurge = ReturnType<typeof createDeletedResultsPurge>;
