import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Reference } from "@shared/api/references";
import { references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { studioFileUrl } from "../files/index.ts";
import { imageBytesOf } from "./resolve.ts";

export type OwnReference = { reference: Reference; thumbKey: string | null };

export async function ownReferences(deps: AppDeps, userId: string, ids: string[]): Promise<Map<string, OwnReference>> {
  if (ids.length === 0) return new Map();
  const rows = await deps.db
    .select({
      id: references.id, kind: references.kind, source: references.source, fileKey: references.fileKey, thumbKey: references.thumbKey,
      width: references.width, height: references.height, durationMs: references.durationMs, bytes: references.bytes,
      resultThumbKey: results.thumbKey, resultWidth: results.width, resultHeight: results.height,
      resultBytes: results.bytes, resultOriginalKey: results.originalKey, resultLastFrameKey: results.lastFrameKey,
    })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.userId, userId), inArray(references.id, [...new Set(ids)])));
  const entries = await Promise.all(
    rows.map(async (r): Promise<[string, OwnReference]> => {
      const thumbKey = r.thumbKey ?? r.resultThumbKey;
      return [
        r.id,
        {
          thumbKey,
          reference: {
            id: r.id, kind: r.kind, thumbUrl: thumbKey ? studioFileUrl(thumbKey) : null,
            width: r.width ?? r.resultWidth ?? 0, height: r.height ?? r.resultHeight ?? 0,
            durationMs: r.kind === "image" ? null : r.durationMs,
            bytes: await imageBytesOf(deps, r),
            source: r.source,
          },
        },
      ];
    }),
  );
  return new Map(entries);
}

export async function ownReferenceImageUrl(deps: AppDeps, userId: string, referenceId: string): Promise<string | null> {
  if (!z.uuid().safeParse(referenceId).success) return null;
  const [row] = await deps.db
    .select({ kind: references.kind, source: references.source, fileKey: references.fileKey, previewKey: results.previewKey, lastFrameKey: results.lastFrameKey })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.id, referenceId), eq(references.userId, userId)));
  if (!row || row.kind !== "image") return null;
  const key = row.fileKey ?? (row.source === "video_frame" ? row.lastFrameKey : row.previewKey);
  return key ? studioFileUrl(key) : null;
}

export async function ownReferenceAudioUrl(deps: AppDeps, userId: string, referenceId: string): Promise<string | null> {
  if (!z.uuid().safeParse(referenceId).success) return null;
  const [row] = await deps.db.select({ kind: references.kind, fileKey: references.fileKey }).from(references).where(and(eq(references.id, referenceId), eq(references.userId, userId)));
  return row && row.kind === "audio" && row.fileKey ? studioFileUrl(row.fileKey) : null;
}
