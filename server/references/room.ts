import { REFERENCE_LIMITS, VIDEO_REFERENCE_LIMITS } from "@shared/limits";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { references } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { HttpError } from "../http/errors.ts";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const WHAT_TO_DO = "Возьмите референс «Из загруженных» или «Из моих работ»";

export const MAX_REFERENCE_MULTIPART_BYTES = Math.max(REFERENCE_LIMITS.maxReferenceBytes, VIDEO_REFERENCE_LIMITS.maxBytes) + MB;

export function sizeLabel(bytes: number): string {
  const [value, unit] = bytes >= GB ? [bytes / GB, "ГБ"] : [bytes / MB, "МБ"];
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(rounded).replace(".", ",")} ${unit}`;
}

export class UploadsFullError extends HttpError {
  constructor(usedBytes: number, limitBytes: number, addingBytes: number | null) {
    super(
      413,
      "uploads_full",
      addingBytes === null || usedBytes >= limitBytes
        ? `Место для ваших загрузок закончилось: занято ${sizeLabel(usedBytes)} из ${sizeLabel(limitBytes)}. ${WHAT_TO_DO}`
        : `Файл не помещается: занято ${sizeLabel(usedBytes)} из ${sizeLabel(limitBytes)}, а он займёт ${sizeLabel(addingBytes)}. Загрузите файл поменьше. ${WHAT_TO_DO}`,
      { usedBytes, limitBytes },
    );
  }
}

async function usedBytes(db: Db | Tx, userId: string): Promise<number> {
  const [row] = await db
    .select({ bytes: sql<string>`coalesce(sum(${references.bytes}), 0)` })
    .from(references)
    .where(and(eq(references.userId, userId), eq(references.source, "upload"), isNull(references.removedAt)));
  return Number(row?.bytes ?? 0);
}

export async function assertUploadsNotFull(deps: Pick<AppDeps, "db" | "config">, userId: string): Promise<void> {
  const used = await usedBytes(deps.db, userId);
  if (used >= deps.config.referenceUploadsMaxBytes) throw new UploadsFullError(used, deps.config.referenceUploadsMaxBytes, null);
}

/** Ранняя проверка квоты до разбора тела: отсекает огромные загрузки и переполненных без сохранённых хэшей. */
export async function assertUploadsNotFullBeforeParse(deps: Pick<AppDeps, "db" | "config">, userId: string, contentLength: number | null): Promise<void> {
  const [row] = await deps.db
    .select({
      bytes: sql<string>`coalesce(sum(${references.bytes}), 0)`,
      hasHashed: sql<boolean>`coalesce(bool_or(${references.contentHash} IS NOT NULL), false)`,
    })
    .from(references)
    .where(and(eq(references.userId, userId), eq(references.source, "upload"), isNull(references.removedAt)));
  const used = Number(row?.bytes ?? 0);
  if (used < deps.config.referenceUploadsMaxBytes) return;
  if (!row?.hasHashed || (contentLength !== null && contentLength > MAX_REFERENCE_MULTIPART_BYTES)) {
    throw new UploadsFullError(used, deps.config.referenceUploadsMaxBytes, null);
  }
}

export async function lockUserUploads(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`reference-uploads:${userId}`}, 0))`);
}

export async function assertRoomForUpload(deps: Pick<AppDeps, "config">, tx: Tx, userId: string, adding: number): Promise<void> {
  await lockUserUploads(tx, userId);
  const used = await usedBytes(tx, userId);
  if (used + adding > deps.config.referenceUploadsMaxBytes) throw new UploadsFullError(used, deps.config.referenceUploadsMaxBytes, adding);
}
