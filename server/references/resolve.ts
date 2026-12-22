import sharp from "sharp";
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import type { GenerationFrames, GenerationReference } from "@shared/api/generations";
import { referenceTooSmall } from "@shared/limits";
import type { FrameInput } from "@shared/video-plan";
import type { Db, Tx } from "../db/client.ts";
import { generationReferences, providerMedia, references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { readFile, storageFor, studioFileUrl } from "../files/index.ts";
import { invalid } from "../http/errors.ts";
import type { GenerationProvider, ProviderName, ReferenceInput } from "../providers/types.ts";
import { REFERENCE_MAX_SIDE, toWebp } from "./upload.ts";

type Role = (typeof generationReferences.$inferSelect)["role"];
type MediaUploader = Pick<GenerationProvider, "name" | "uploadMedia" | "referencesBy" | "mediaTtlMs">;
type MediaInput = { mediaId: string; bytes?: number; durationMs?: number };

export const PROVIDER_MEDIA_TTL_MS = 7 * 24 * 60 * 60_000;
const MIN_VIDEO_IMAGE_LIMIT_BYTES = 5 * 1024 * 1024;

export async function providerJpegOf(data: Buffer, alreadyFitted: boolean): Promise<Buffer> {
  const fitted = alreadyFitted ? data : await fitForProvider(data);
  return sharp(fitted).flatten({ background: "#fff" }).jpeg({ quality: 92 }).toBuffer();
}

export async function imageBytesOf(
  deps: Pick<AppDeps, "config">,
  r: {
    kind: string;
    source: string;
    bytes: number | null;
    fileKey: string | null;
    resultBytes?: number | null;
    resultOriginalKey?: string | null;
    resultLastFrameKey?: string | null;
  },
): Promise<number | null> {
  if (r.kind !== "image") return r.bytes;
  if (r.bytes !== null) return r.bytes;
  const key = r.fileKey ?? (r.source === "video_frame" ? r.resultLastFrameKey : r.resultOriginalKey);
  let raw: number | null = r.source === "result" && r.resultBytes != null ? r.resultBytes : null;
  if (raw === null && key) {
    const info = await storageFor(deps.config).stat(key).catch(() => null);
    raw = info?.size ?? null;
  }
  if (raw === null) return null;
  if (raw > MIN_VIDEO_IMAGE_LIMIT_BYTES && r.source !== "upload" && key) {
    // Для студийных PNG/кадров > 5 МБ провайдеру уходит уменьшенный JPEG — измеряем реальный итоговый размер.
    const file = await readFile(deps.config, key).catch(() => null);
    if (file) {
      const prepared = await providerJpegOf(file.data, false).catch(() => null);
      if (prepared) return prepared.length;
    }
  }
  return raw;
}

export const resolveForGeneration = async (deps: AppDeps, userId: string, referenceIds: string[]): Promise<{ id: string }[]> =>
  (await sizedForGeneration(deps, userId, referenceIds, "referenceIds", { videos: false })).map(({ id }) => ({ id }));

function sentSize(width: number, height: number): { width: number; height: number } {
  const scale = REFERENCE_MAX_SIDE / Math.max(width, height);
  return scale < 1 ? { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) } : { width, height };
}

export async function sizedForGeneration(deps: AppDeps, userId: string, ids: string[], path: string, { videos }: { videos: boolean }): Promise<FrameInput[]> {
  if (ids.length === 0) return [];
  const unique = [...new Set(ids)];
  const own = await deps.db
    .select({
      id: references.id, source: references.source, kind: references.kind,
      width: references.width, height: references.height, durationMs: references.durationMs,
      bytes: references.bytes, fileKey: references.fileKey,
      resultWidth: results.width, resultHeight: results.height, resultBytes: results.bytes,
      resultOriginalKey: results.originalKey, resultLastFrameKey: results.lastFrameKey,
    })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.userId, userId), inArray(references.id, unique)));
  if (own.length !== unique.length) throw invalid([{ path, message: "Референс не найден. Уберите его и добавьте снова" }]);
  const media = own.find((r) => r.kind !== "image");
  if (!videos && media) {
    const kind = media.kind === "audio" ? "Аудио" : "Видео";
    throw invalid([{ path, message: path === "referenceIds" ? `${kind} в референсы — только в режиме «Видео»` : "Кадр должен быть картинкой" }]);
  }
  const entries = await Promise.all(
    own.map(async (r): Promise<[string, FrameInput]> => {
      if (r.kind !== "image") {
        return [r.id, { id: r.id, kind: r.kind, width: r.width ?? 0, height: r.height ?? 0, durationMs: r.durationMs ?? 0, bytes: r.bytes ?? 0 }];
      }
      const bytes = await imageBytesOf(deps, r);
      return [r.id, { id: r.id, ...sentSize(r.width ?? r.resultWidth ?? 0, r.height ?? r.resultHeight ?? 0), ...(bytes !== null ? { bytes } : {}) }];
    }),
  );
  const byId = new Map(entries);
  const inputs = ids.map((id) => byId.get(id)!);
  for (const input of inputs) {
    const small = input.kind === "video" || input.kind === "audio" ? null : referenceTooSmall(input);
    if (small) throw invalid([{ path, message: small }]);
  }
  return inputs;
}

/** Очистить кэш загруженных медиафайлов провайдера для набора ключей (при смене ключа или профиля MCP). */
export async function clearKeySetProviderMedia(
  db: Db | Tx,
  keySetId: string,
  provider?: ProviderName,
): Promise<void> {
  await db
    .delete(providerMedia)
    .where(provider ? and(eq(providerMedia.keySetId, keySetId), eq(providerMedia.provider, provider)) : eq(providerMedia.keySetId, keySetId));
}

export async function lockForGeneration(tx: Tx, userId: string, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const rows = await tx.select({ id: references.id }).from(references).where(and(eq(references.userId, userId), inArray(references.id, unique))).for("share");
  if (rows.length !== unique.length) throw invalid([{ path: "referenceIds", message: "Референс не найден. Уберите его и добавьте снова" }]);
}

function referencesOf(deps: AppDeps, generationId: string, roles: Role[]) {
  return deps.db
    .select({
      id: references.id, role: generationReferences.role, source: references.source, kind: references.kind, durationMs: references.durationMs,
      mime: references.mime, fileKey: references.fileKey,
      thumbKey: references.thumbKey, width: references.width, height: references.height, bytes: references.bytes,
      resultWidth: results.width, resultHeight: results.height, resultBytes: results.bytes,
      resultOriginalKey: results.originalKey, resultLastFrameKey: results.lastFrameKey, resultThumbKey: results.thumbKey,
    })
    .from(generationReferences)
    .innerJoin(references, eq(references.id, generationReferences.referenceId))
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(generationReferences.generationId, generationId), inArray(generationReferences.role, roles)))
    .orderBy(asc(generationReferences.position));
}

type ReferenceRow = Awaited<ReturnType<typeof referencesOf>>[number];

async function shown(deps: AppDeps, row: ReferenceRow): Promise<GenerationReference> {
  const thumbKey = row.thumbKey ?? row.resultThumbKey;
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    thumbUrl: thumbKey ? studioFileUrl(thumbKey) : null,
    width: row.width ?? row.resultWidth ?? 0,
    height: row.height ?? row.resultHeight ?? 0,
    durationMs: row.kind === "image" ? null : row.durationMs,
    bytes: await imageBytesOf(deps, row),
  };
}

export const listForGeneration = async (deps: AppDeps, generationId: string): Promise<GenerationReference[]> =>
  Promise.all((await referencesOf(deps, generationId, ["reference"])).map((r) => shown(deps, r)));

export async function framesForGeneration(deps: AppDeps, generationId: string): Promise<GenerationFrames> {
  const rows = await referencesOf(deps, generationId, ["first_frame", "last_frame"]);
  const frame = async (role: Role) => { const r = rows.find((c) => c.role === role); return r ? shown(deps, r) : null; };
  const [first, last] = await Promise.all([frame("first_frame"), frame("last_frame")]);
  return { first, last };
}

export async function fitForProvider(data: Buffer): Promise<Buffer> {
  const meta = await sharp(data).metadata();
  if (meta.format === "webp" && Math.max(meta.width ?? 0, meta.height ?? 0) <= REFERENCE_MAX_SIDE) return data;
  return (await toWebp(data, REFERENCE_MAX_SIDE, 90)).data;
}

async function dataUriOf(deps: AppDeps, row: ReferenceRow, format: "webp" | "jpeg" = "webp"): Promise<string> {
  const key = row.fileKey ?? (row.source === "video_frame" ? row.resultLastFrameKey : row.resultOriginalKey);
  const file = key ? await readFile(deps.config, key) : null;
  if (!file) throw new Error(`референс ${row.id}: файла нет`);
  if (format === "jpeg") return `data:image/jpeg;base64,${(await providerJpegOf(file.data, row.source === "upload")).toString("base64")}`;
  const data = row.source === "upload" ? file.data : await fitForProvider(file.data);
  return `data:image/webp;base64,${data.toString("base64")}`;
}

async function imageInputs(deps: AppDeps, rows: ReferenceRow[], uploader?: MediaUploader, format: "webp" | "jpeg" = "webp", keySetId?: string | null): Promise<ReferenceInput[]> {
  if (uploader?.referencesBy !== "url") return Promise.all(rows.map(async (r) => ({ referenceId: r.id, dataUri: await dataUriOf(deps, r, format) })));
  const inputs: ReferenceInput[] = [];
  for (const r of rows) {
    const dataUri = await dataUriOf(deps, r, format);
    inputs.push({ referenceId: r.id, dataUri, url: await rememberedUpload(deps, r.id, uploader, async () => dataUri, keySetId) });
  }
  return inputs;
}

export const dataUrisForGeneration = async (deps: AppDeps, generationId: string, uploader?: MediaUploader, keySetId?: string | null): Promise<ReferenceInput[]> =>
  imageInputs(deps, await referencesOf(deps, generationId, ["reference"]), uploader, "webp", keySetId);

export function providerMediaOf(
  deps: AppDeps,
  reference: { id: string; fileKey: string | null; mime?: string | null },
  uploader: MediaUploader,
  dataUriOfFile: (data: Buffer) => string | Promise<string> = (d) => `data:${reference.mime ?? "video/mp4"};base64,${d.toString("base64")}`,
  keySetId?: string | null,
): Promise<string> {
  return rememberedUpload(
    deps,
    reference.id,
    uploader,
    async () => {
      const file = reference.fileKey ? await readFile(deps.config, reference.fileKey) : null;
      if (!file) throw new Error(`референс ${reference.id}: файла нет`);
      return dataUriOfFile(file.data);
    },
    keySetId,
  );
}

async function rememberedUpload(deps: AppDeps, referenceId: string, uploader: MediaUploader, load: () => Promise<string>, keySetId?: string | null): Promise<string> {
  const now = deps.clock.now();
  const staleBefore = new Date(now.getTime() - (uploader.mediaTtlMs ?? PROVIDER_MEDIA_TTL_MS));
  const scopedKeySetId = keySetId ?? null;
  const keySetMatches = scopedKeySetId !== null ? eq(providerMedia.keySetId, scopedKeySetId) : isNull(providerMedia.keySetId);
  const rememberedNow = async () =>
    (await deps.db
      .select({ mediaId: providerMedia.mediaId, at: providerMedia.uploadedAt })
      .from(providerMedia)
      .where(and(eq(providerMedia.referenceId, referenceId), eq(providerMedia.provider, uploader.name), keySetMatches)))[0];
  const remembered = await rememberedNow();
  if (remembered?.mediaId && remembered.at && remembered.at > staleBefore) return remembered.mediaId;
  const mediaId = await uploader.uploadMedia(await load());
  const shouldOverwrite = scopedKeySetId !== null
    ? or(isNull(providerMedia.keySetId), ne(providerMedia.keySetId, scopedKeySetId), lt(providerMedia.uploadedAt, staleBefore))
    : or(isNotNull(providerMedia.keySetId), lt(providerMedia.uploadedAt, staleBefore));
  await deps.db
    .insert(providerMedia)
    .values({ referenceId, provider: uploader.name, keySetId: scopedKeySetId, mediaId, uploadedAt: now })
    .onConflictDoUpdate({ target: [providerMedia.referenceId, providerMedia.provider], set: { keySetId: scopedKeySetId, mediaId, uploadedAt: now }, setWhere: shouldOverwrite });
  return (await rememberedNow())?.mediaId ?? mediaId;
}

export async function videoInputsForGeneration(deps: AppDeps, generationId: string, uploader: MediaUploader, keySetId?: string | null) {
  const rows = await referencesOf(deps, generationId, ["first_frame", "last_frame", "reference"]);
  const frames = rows.filter((r) => r.role !== "reference").sort((a, b) => (a.role === "first_frame" ? -1 : b.role === "first_frame" ? 1 : 0));
  const referenceRows = rows.filter((r) => r.role === "reference");
  const mediaOf = async (kind: "video" | "audio"): Promise<MediaInput[]> => {
    const inputs: MediaInput[] = [];
    for (const r of referenceRows.filter((c) => c.kind === kind)) {
      const mediaId = await providerMediaOf(deps, r, uploader, undefined, keySetId);
      inputs.push({ mediaId, ...(r.bytes !== null && { bytes: r.bytes }), ...(r.durationMs !== null && { durationMs: r.durationMs }) });
    }
    return inputs;
  };
  const videoReferences = await mediaOf("video");
  const audioReferences = await mediaOf("audio");
  const frameInputs = await imageInputs(deps, frames, uploader, "jpeg", keySetId);
  return {
    frames: frameInputs.map((input, i) => ({ slot: frames[i]!.role === "first_frame" ? ("first" as const) : ("last" as const), ...input })),
    references: await imageInputs(deps, referenceRows.filter((r) => r.kind === "image"), uploader, "jpeg", keySetId),
    videoReferences,
    audioReferences,
  };
}
