import { inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { generations, imageMasks, references, results } from "../db/schema.ts";

export type FilesReferenced = (keys: readonly string[]) => Promise<boolean>;

export async function fileKeysReferenced(db: Db, keys: readonly string[]): Promise<boolean> {
  if (keys.length === 0) return false;
  const list = [...keys];
  const anyOf = (...cols: SQLWrapper[]) => or(...cols.map((c) => inArray(c, list)));
  const checks: Promise<unknown[]>[] = [
    db.select({ one: sql`1` }).from(results).where(anyOf(results.originalKey, results.previewKey, results.middleKey, results.thumbKey, results.clipKey, results.lastFrameKey)).limit(1),
    db.select({ one: sql`1` }).from(references).where(anyOf(references.fileKey, references.thumbKey)).limit(1),
    db.select({ one: sql`1` }).from(imageMasks).where(anyOf(imageMasks.sourceKey, imageMasks.fileKey)).limit(1),
  ];
  if (list.some((k) => k.includes("/mask/"))) {
    checks.push(db.select({ one: sql`1` }).from(generations).where(inArray(sql`${generations.params} #>> '{edit,maskKey}'`, list)).limit(1));
  }
  return (await Promise.all(checks)).some((rows) => rows.length > 0);
}

export const referencedIn = (db: Db): FilesReferenced => (keys) => fileKeysReferenced(db, keys);
