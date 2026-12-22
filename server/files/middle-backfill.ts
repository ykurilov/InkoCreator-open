import { and, asc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { results } from "../db/schema.ts";
import { middleFromPreview } from "./images.ts";
import { createLimiter } from "./limiter.ts";
import { dropUnreferencedFiles } from "./orphans.ts";
import { fileKeysReferenced } from "./referenced.ts";
import { storageFor } from "./storage-for.ts";

export type MiddleBackfillOptions = { batchSize?: number; concurrency?: number; log?: (line: string) => void; shouldStop?: () => boolean };
export type MiddleBackfillReport = { made: number; failed: number };

export async function backfillMiddleImages(deps: { db: Db; config: Config }, options: MiddleBackfillOptions = {}): Promise<MiddleBackfillReport> {
  const { batchSize = 50, concurrency = 2, log = () => {}, shouldStop = () => false } = options;
  const limit = createLimiter(concurrency);
  const storage = storageFor(deps.config);
  const report: MiddleBackfillReport = { made: 0, failed: 0 };
  const started = Date.now();

  let after: string | undefined;
  while (!shouldStop()) {
    const batch = await deps.db
      .select({ id: results.id, previewKey: results.previewKey })
      .from(results)
      .where(and(eq(results.status, "ready"), isNull(results.middleKey), isNotNull(results.previewKey), after ? gt(results.id, after) : undefined))
      .orderBy(asc(results.id))
      .limit(batchSize);
    if (batch.length === 0) break;
    await Promise.all(
      batch.map((row) =>
        limit(async () => {
          const key = row.previewKey!.replace("/preview/", "/middle/");
          try {
            const preview = await storage.get(row.previewKey!);
            if (!preview) throw new Error("нет превью в хранилище");
            await storage.put(key, await middleFromPreview(preview.data), "image/webp");
            const updated = await deps.db.update(results).set({ middleKey: key }).where(and(eq(results.id, row.id), isNull(results.middleKey))).returning({ id: results.id });
            if (updated.length === 0) await dropUnreferencedFiles(deps.config, [key], () => fileKeysReferenced(deps.db, [key]), "files/middle-backfill");
            report.made++;
          } catch (error) {
            report.failed++;
            log(`сбой: работа ${row.id.slice(0, 8)}: ${(error as Error).message}`);
          }
        }),
      ),
    );
    after = batch[batch.length - 1]!.id;
    log(`сделано ${report.made}, сбоев ${report.failed}, ${Math.round((Date.now() - started) / 1000)} с`);
    if (batch.length < batchSize) break;
  }
  return report;
}
