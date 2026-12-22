import { and, desc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { ReferenceKind, UploadedReferencesPage } from "@shared/api/references";
import { characterSheets, references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { studioFileUrl } from "../files/index.ts";
import { imageBytesOf } from "./resolve.ts";

export async function uploadedReferences(
  deps: AppDeps,
  userId: string,
  options: { cursor?: string; limit: number; kind?: ReferenceKind },
): Promise<UploadedReferencesPage> {
  const rows = await deps.db
    .select({
      id: references.id, kind: references.kind, source: references.source, fileKey: references.fileKey, thumbKey: references.thumbKey,
      width: references.width, height: references.height, durationMs: references.durationMs, bytes: references.bytes,
      createdAt: references.createdAt, sheet: characterSheets.referenceId,
      resultThumbKey: results.thumbKey, resultBytes: results.bytes, resultOriginalKey: results.originalKey, resultLastFrameKey: results.lastFrameKey,
    })
    .from(references)
    .leftJoin(characterSheets, eq(characterSheets.referenceId, references.id))
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(
      eq(references.userId, userId),
      or(eq(references.source, "upload"), and(isNotNull(characterSheets.referenceId), isNull(results.deletedAt))),
      isNull(references.removedAt),
      options.kind ? eq(references.kind, options.kind) : undefined,
      options.cursor ? lt(references.id, options.cursor) : undefined,
    ))
    .orderBy(desc(references.id))
    .limit(options.limit + 1);
  const page = rows.slice(0, options.limit);
  return {
    items: await Promise.all(
      page.map(async (r) => {
        const thumbKey = r.thumbKey ?? r.resultThumbKey;
        return {
          id: r.id, kind: r.kind, thumbUrl: thumbKey ? studioFileUrl(thumbKey) : null,
          width: r.width ?? 0, height: r.height ?? 0, durationMs: r.kind === "image" ? null : r.durationMs,
          bytes: await imageBytesOf(deps, r), source: r.source, createdAt: r.createdAt.toISOString(), characterSheet: r.sheet !== null,
        };
      }),
    ),
    nextCursor: rows.length > options.limit ? page[page.length - 1]!.id : null,
  };
}

const ownInWindow = (deps: AppDeps, userId: string, ids: string[]) =>
  and(
    eq(references.userId, userId),
    inArray(references.id, [...new Set(ids)]),
    or(eq(references.source, "upload"), inArray(references.id, deps.db.select({ id: characterSheets.referenceId }).from(characterSheets).where(eq(characterSheets.userId, userId)))),
  );

export async function removeUploaded(deps: AppDeps, userId: string, ids: string[]): Promise<string[]> {
  await deps.db.update(references).set({ removedAt: deps.clock.now() }).where(and(ownInWindow(deps, userId, ids), isNull(references.removedAt)));
  return (await deps.db.select({ id: references.id }).from(references).where(and(ownInWindow(deps, userId, ids), isNotNull(references.removedAt)))).map((r) => r.id);
}

export async function restoreUploaded(deps: AppDeps, userId: string, ids: string[]): Promise<string[]> {
  await deps.db.update(references).set({ removedAt: null }).where(ownInWindow(deps, userId, ids));
  return (await deps.db.select({ id: references.id }).from(references).where(ownInWindow(deps, userId, ids))).map((r) => r.id);
}
