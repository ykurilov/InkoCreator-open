import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { AUDIO_FORMATS, AUDIO_REFERENCE_LIMITS, AUDIO_TOO_LONG, mediaTypeOf, REFERENCE_LIMITS, referenceTooSmall, VIDEO_REFERENCE_LIMITS, VIDEO_TOO_LONG } from "@shared/limits";
import type { Reference } from "@shared/api/references";
import { withTransaction, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { references } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { fileKey, saveFile, storeReferenceAudio, storeReferenceVideo, studioFileUrl, THUMB_MAX, VideoFileError } from "../files/index.ts";
import { dropUnreferencedFiles } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { assertRoomForUpload, assertUploadsNotFull, lockUserUploads } from "./room.ts";

export const REFERENCE_MAX_SIDE = REFERENCE_LIMITS.maxReferenceSide;
export const tooLarge = () => new HttpError(413, "too_large", `Файл больше ${REFERENCE_LIMITS.maxReferenceBytes / 1024 / 1024} МБ`);
export const unsupportedType = () => new HttpError(415, "unsupported_type", `Такой формат не подходит. Нужен JPEG, PNG, WEBP, AVIF, видео MP4, MOV, WEBM или аудио ${AUDIO_FORMATS}`);
export const isVideoType = (type: string) => (VIDEO_REFERENCE_LIMITS.types as readonly string[]).includes(type);
export const isAudioType = (type: string) => (AUDIO_REFERENCE_LIMITS.types as readonly string[]).includes(type);
export type UploadOutcome = { created: boolean; reference: Reference };

const onSameUpload = { target: [references.userId, references.contentHash], where: sql`content_hash IS NOT NULL` };
const contentHashOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export const toWebp = (data: Buffer, max: number, quality: number) =>
  sharp(data, { limitInputPixels: REFERENCE_LIMITS.maxReferencePixels })
    .rotate()
    .resize({ width: max, height: max, fit: "inside", withoutEnlargement: true })
    .webp({ quality })
    .toBuffer({ resolveWithObject: true });

async function allowedSize(data: Buffer): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(data).metadata();
    if (!meta.width || !meta.height) return null;
    if (meta.format === "heif") return meta.compression === "av1" ? { width: meta.width, height: meta.height } : null;
    return meta.format === "jpeg" || meta.format === "png" || meta.format === "webp" ? { width: meta.width, height: meta.height } : null;
  } catch { return null; }
}

function toRefDto(row: typeof references.$inferSelect): Reference {
  return {
    id: row.id,
    kind: row.kind,
    thumbUrl: row.thumbKey ? studioFileUrl(row.thumbKey) : null,
    width: row.width ?? 0,
    height: row.height ?? 0,
    durationMs: row.kind === "image" ? null : row.durationMs,
    bytes: row.bytes,
    source: row.source,
  };
}

async function existingUpload(deps: AppDeps, userId: string, contentHash: string): Promise<Reference | null> {
  const [found] = await deps.db
    .select()
    .from(references)
    .where(and(eq(references.userId, userId), eq(references.contentHash, contentHash)))
    .limit(1);
  if (!found) return null;
  if (found.removedAt === null) return toRefDto(found);
  return withTransaction(deps.db, async (tx) => {
    await lockUserUploads(tx, userId);
    const [fresh] = await tx
      .select()
      .from(references)
      .where(and(eq(references.userId, userId), eq(references.contentHash, contentHash)))
      .limit(1);
    if (!fresh) return null;
    if (fresh.removedAt === null) return toRefDto(fresh);
    if (fresh.source === "upload" && (fresh.bytes ?? 0) > 0) await assertRoomForUpload(deps, tx, userId, fresh.bytes ?? 0);
    const [restored] = await tx
      .update(references)
      .set({ removedAt: null })
      .where(eq(references.id, fresh.id))
      .returning();
    return toRefDto(restored ?? fresh);
  });
}

export async function dropOrphanFiles(deps: Pick<AppDeps, "db" | "config">, referenceId: string, keys: string[]): Promise<void> {
  await dropUnreferencedFiles(deps.config, keys, async () => (await deps.db.select({ id: references.id }).from(references).where(eq(references.id, referenceId))).length > 0, "references");
}

function rejectMedia(error: unknown, kind: "video" | "audio"): never {
  if (error instanceof VideoFileError) {
    if (error.code === "too_long") throw invalid([{ path: "file", message: kind === "video" ? VIDEO_TOO_LONG : AUDIO_TOO_LONG }]);
    if (error.code === "not_a_video") throw invalid([{ path: "file", message: "В файле нет видео" }]);
    if (error.code === "not_audio") throw invalid([{ path: "file", message: "В файле нет звука" }]);
    if (error.code === "processing_failed") throw invalid([{ path: "file", message: kind === "video" ? "Видео не получилось обработать" : "Аудио не получилось обработать" }]);
  }
  throw error;
}
export const videoRejected = (error: unknown): never => rejectMedia(error, "video");

type CommitTxResult =
  | { kind: "unclaimed" }
  | { kind: "reused"; row: typeof references.$inferSelect }
  | { kind: "inserted"; row: typeof references.$inferSelect }
  | { kind: "conflict" };

async function commitReferenceInsert(
  deps: AppDeps,
  id: string,
  userId: string,
  keys: string[],
  bytes: number,
  values: typeof references.$inferInsert,
  opts: { checkQuota: boolean; contentHash?: string; claim?: (tx: Tx) => Promise<boolean> },
): Promise<UploadOutcome | null> {
  const outcome = await withTransaction<CommitTxResult>(deps.db, async (tx) => {
    if (opts.claim && !(await opts.claim(tx))) return { kind: "unclaimed" };
    if (opts.checkQuota) {
      await lockUserUploads(tx, userId);
      if (opts.contentHash) {
        const [existing] = await tx
          .select()
          .from(references)
          .where(and(eq(references.userId, userId), eq(references.source, "upload"), eq(references.contentHash, opts.contentHash)))
          .limit(1);
        if (existing) {
          if (existing.removedAt === null) return { kind: "reused", row: existing };
          const adding = existing.bytes ?? bytes;
          if (adding > 0) await assertRoomForUpload(deps, tx, userId, adding);
          const [restored] = await tx
            .update(references)
            .set({ removedAt: null })
            .where(eq(references.id, existing.id))
            .returning();
          return { kind: "reused", row: restored ?? existing };
        }
      }
      await assertRoomForUpload(deps, tx, userId, bytes);
    }
    const inserted = await tx.insert(references).values(values).onConflictDoNothing(onSameUpload).returning();
    return inserted[0] ? { kind: "inserted", row: inserted[0] } : { kind: "conflict" };
  }).catch(async (error: unknown) => {
    await dropOrphanFiles(deps, id, keys);
    throw error;
  });
  if (outcome.kind === "unclaimed") {
    await dropOrphanFiles(deps, id, keys);
    return null;
  }
  if (outcome.kind === "reused") {
    await dropOrphanFiles(deps, id, keys);
    return { created: false, reference: toRefDto(outcome.row) };
  }
  if (outcome.kind === "conflict" && opts.contentHash) {
    await dropOrphanFiles(deps, id, keys);
    return { created: false, reference: (await existingUpload(deps, userId, opts.contentHash))! };
  }
  if (outcome.kind === "inserted") {
    return { created: true, reference: toRefDto(outcome.row) };
  }
  await dropOrphanFiles(deps, id, keys);
  return null;
}

export async function saveVideoReference(
  deps: AppDeps,
  userId: string,
  data: Buffer,
  row: { source: "upload"; contentHash: string } | { source: "result"; resultId: string },
  claim?: (tx: Tx) => Promise<boolean>,
): Promise<UploadOutcome | null> {
  const id = newId();
  const stored = await storeReferenceVideo(deps.config, {
    userId, referenceId: id, data, maxDurationMs: VIDEO_REFERENCE_LIMITS.maxDurationMs, maxSide: VIDEO_REFERENCE_LIMITS.maxSide, referenced: referencedIn(deps.db),
  }).catch(videoRejected);
  return commitReferenceInsert(
    deps, id, userId, [stored.fileKey, stored.thumbKey], stored.bytes,
    { id, userId, ...row, kind: "video", fileKey: stored.fileKey, thumbKey: stored.thumbKey, width: stored.width, height: stored.height, bytes: stored.bytes, mime: "video/mp4", durationMs: stored.durationMs, createdAt: deps.clock.now() },
    { checkQuota: row.source === "upload", contentHash: row.source === "upload" ? row.contentHash : undefined, claim },
  );
}

export async function uploadReference(deps: AppDeps, userId: string, original: File): Promise<UploadOutcome> {
  const detected = mediaTypeOf(original);
  const file = detected && detected !== original.type ? new File([original], original.name, { type: detected }) : original;
  const isVideo = isVideoType(file.type);
  const isAudio = isAudioType(file.type);
  if (isVideo && file.size > VIDEO_REFERENCE_LIMITS.maxBytes) throw new HttpError(413, "too_large", `Видео больше ${VIDEO_REFERENCE_LIMITS.maxBytes / 1024 / 1024} МБ`);
  if (isAudio && file.size > AUDIO_REFERENCE_LIMITS.maxBytes) throw new HttpError(413, "too_large", `Аудио больше ${AUDIO_REFERENCE_LIMITS.maxBytes / 1024 / 1024} МБ`);
  if (!isVideo && !isAudio) {
    if (file.size > REFERENCE_LIMITS.maxReferenceBytes) throw tooLarge();
    if (!(REFERENCE_LIMITS.referenceTypes as readonly string[]).includes(file.type)) throw unsupportedType();
  }

  const input = Buffer.from(await file.arrayBuffer());
  const contentHash = contentHashOf(input);
  const existing = await existingUpload(deps, userId, contentHash);
  if (existing) return { created: false, reference: existing };
  await assertUploadsNotFull(deps, userId);

  if (isVideo) return (await saveVideoReference(deps, userId, input, { source: "upload", contentHash }))!;

  const id = newId();
  if (isAudio) {
    const stored = await storeReferenceAudio(deps.config, {
      userId, referenceId: id, data: input, maxDurationMs: AUDIO_REFERENCE_LIMITS.maxDurationMs, overrunMs: AUDIO_REFERENCE_LIMITS.durationOverrunMs, referenced: referencedIn(deps.db),
    }).catch((err) => rejectMedia(err, "audio"));
    return (await commitReferenceInsert(
      deps, id, userId, [stored.fileKey], stored.bytes,
      { id, userId, source: "upload", kind: "audio", fileKey: stored.fileKey, bytes: stored.bytes, mime: "audio/mpeg", durationMs: stored.durationMs, contentHash, createdAt: deps.clock.now() },
      { checkQuota: true, contentHash },
    ))!;
  }

  const size = await allowedSize(input);
  if (!size) throw unsupportedType();
  if (size.width * size.height > REFERENCE_LIMITS.maxReferencePixels) throw new HttpError(413, "too_large", `Картинка больше ${REFERENCE_LIMITS.maxReferencePixels / 1_000_000} Мп`);
  const [main, thumb] = await Promise.all([toWebp(input, REFERENCE_MAX_SIDE, 90), toWebp(input, THUMB_MAX, 80)]).catch(() => {
    throw new HttpError(415, "unsupported_type", "Файл не читается как картинка");
  });
  const small = referenceTooSmall(main.info);
  if (small) throw invalid([{ path: "file", message: small }]);

  const keys = { fileKey: fileKey(userId, "reference", id, "webp"), thumbKey: fileKey(userId, "thumb", id, "webp") };
  const saves = await Promise.allSettled([saveFile(deps.config, keys.fileKey, main.data, "image/webp"), saveFile(deps.config, keys.thumbKey, thumb.data, "image/webp")]);
  const failedSave = saves.find((s) => s.status === "rejected");
  if (failedSave) { await dropOrphanFiles(deps, id, [keys.fileKey, keys.thumbKey]); throw failedSave.reason; }

  return (await commitReferenceInsert(
    deps, id, userId, [keys.fileKey, keys.thumbKey], main.data.length,
    { id, userId, source: "upload", ...keys, width: main.info.width, height: main.info.height, bytes: main.data.length, mime: "image/webp", contentHash, createdAt: deps.clock.now() },
    { checkQuota: true, contentHash },
  ))!;
}
