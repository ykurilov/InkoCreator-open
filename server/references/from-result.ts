import { and, eq, isNull, sql } from "drizzle-orm";
import { referenceTooSmall } from "@shared/limits";
import type { Reference } from "@shared/api/references";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { fileKey, readFile, saveFile, studioFileUrl, THUMB_MAX } from "../files/index.ts";
import { settleFreshWrites } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { HttpError, invalid, notFound, videoExpired } from "../http/errors.ts";
import { imageBytesOf, providerJpegOf } from "./resolve.ts";
import { dropOrphanFiles, saveVideoReference, toWebp } from "./upload.ts";

const MIN_VIDEO_IMAGE_LIMIT_BYTES = 5 * 1024 * 1024;

export async function referenceFromResult(deps: AppDeps, userId: string, resultId: string, frame?: "last"): Promise<{ created: boolean; reference: Reference }> {
  const [result] = await deps.db.select().from(results).where(and(eq(results.id, resultId), eq(results.userId, userId), isNull(results.deletedAt)));
  if (!result) throw notFound();
  const source = frame ? "video_frame" : "result";
  if (result.kind === "video") {
    if (result.status !== "ready" || (frame && !result.lastFrameKey)) throw invalid([{ path: "resultId", message: "Видео ещё не готово. Дождитесь его и попробуйте снова" }]);
    if (!frame && (result.fileExpiredAt !== null || !result.originalKey)) throw videoExpired();
  } else {
    if (frame) throw invalid([{ path: "frame", message: "Последний кадр есть только у видео" }]);
    if (result.status !== "ready") throw notFound();
  }
  if (result.kind === "image" || frame) {
    const small = referenceTooSmall({ width: result.width ?? 0, height: result.height ?? 0 });
    if (small) throw invalid([{ path: "resultId", message: small }]);
  }

  type Row = Pick<typeof references.$inferSelect, "id" | "kind" | "fileKey" | "thumbKey" | "width" | "height" | "durationMs" | "bytes">;
  const toRef = async (row: Row): Promise<Reference> => {
    const thumbKey = row.thumbKey ?? result.thumbKey;
    const bytes = await imageBytesOf(deps, {
      kind: row.kind,
      source,
      bytes: row.bytes,
      fileKey: row.fileKey,
      resultBytes: result.bytes,
      resultOriginalKey: result.originalKey,
      resultLastFrameKey: result.lastFrameKey,
    });
    return {
      id: row.id,
      kind: row.kind,
      thumbUrl: thumbKey ? studioFileUrl(thumbKey) : null,
      width: row.width ?? result.width,
      height: row.height ?? result.height,
      durationMs: row.kind === "video" ? row.durationMs : null,
      bytes,
      source,
    };
  };
  const existing = (db: Db | Tx) =>
    db
      .select({
        id: references.id, kind: references.kind, fileKey: references.fileKey, thumbKey: references.thumbKey,
        width: references.width, height: references.height, durationMs: references.durationMs, bytes: references.bytes,
      })
      .from(references)
      .where(and(eq(references.userId, userId), eq(references.source, source), eq(references.resultId, resultId)))
      .limit(1)
      .then(([r]) => r);
  const lock = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`reference-from-result:${userId}:${source}:${resultId}`}, 0))`);

  const found = await existing(deps.db);
  if (found) return { created: false, reference: await toRef(found) };

  if (result.kind === "video" && !frame) {
    const file = await readFile(deps.config, result.originalKey!);
    if (!file) throw new HttpError(409, "conflict", "Видео уже недоступно");
    let winner: Row | undefined;
    const saved = await saveVideoReference(deps, userId, file.data, { source: "result", resultId }, async (tx) => {
      await lock(tx);
      winner = await existing(tx);
      return !winner;
    });
    return saved ?? { created: false, reference: await toRef(winner!) };
  }

  const id = newId();
  let thumbKey: string | null = null;
  let imageBytes: number | null = null;
  if (frame) {
    const file = await readFile(deps.config, result.lastFrameKey!);
    if (!file) throw new HttpError(409, "conflict", "Последний кадр видео уже недоступен");
    imageBytes = file.data.length > MIN_VIDEO_IMAGE_LIMIT_BYTES
      ? (await providerJpegOf(file.data, false).catch(() => file.data)).length
      : file.data.length;
    const thumb = await toWebp(file.data, THUMB_MAX, 80);
    thumbKey = fileKey(userId, "thumb", id, "webp");
    await settleFreshWrites(deps.config, [thumbKey], [saveFile(deps.config, thumbKey, thumb.data, "image/webp")], "references", referencedIn(deps.db));
  } else {
    imageBytes = await imageBytesOf(deps, {
      kind: "image",
      source: "result",
      bytes: null,
      fileKey: null,
      resultBytes: result.bytes,
      resultOriginalKey: result.originalKey,
      resultLastFrameKey: null,
    });
  }
  const dropThumb = async () => { if (thumbKey) await dropOrphanFiles(deps, id, [thumbKey]); };
  const outcome = await withTransaction(deps.db, async (tx) => {
    await lock(tx);
    const again = await existing(tx);
    if (again) return { created: false, row: again };
    const [row] = await tx
      .insert(references)
      .values({ id, userId, source, resultId, thumbKey, width: result.width, height: result.height, bytes: imageBytes, createdAt: deps.clock.now() })
      .returning();
    return { created: true, row: row! };
  }).catch(async (error: unknown) => { await dropThumb(); throw error; });
  if (!outcome.created) await dropThumb();
  return { created: outcome.created, reference: await toRef(outcome.row) };
}
