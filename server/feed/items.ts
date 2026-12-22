// Сборка FeedItem и выборки ленты.
import { and, desc, eq, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { isBackgroundRemoval, isImageEdit } from "@shared/api/edit-kinds";
import type { FeedItem, FeedPage } from "@shared/api/feed";
import { ACTUAL_COST_REFUND, EDIT_SAVE_FAILED, failureMessage } from "@shared/failures";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { studioFileUrl } from "../files/index.ts";

const DAY_MS = 24 * 60 * 60_000;
export const CARD_PROMPT_LENGTH = 300;
const ORIGINAL_FORMATS = { png: "png", jpg: "jpeg", webp: "webp", svg: "svg", gif: "gif" } as const;
const isUpscaleLevel = (value: string | null | undefined): value is "2K" | "4K" | "8K" =>
  value === "2K" || value === "4K" || value === "8K";

export type ResultRow = typeof results.$inferSelect;
export type FeedRow = {
  result: ResultRow; prompt: string; modelId: string; transparent: boolean;
  upscaleFactor?: number | null; upscaleLevel?: string | null; sourceResultId?: string | null;
  brushEdit?: boolean; variantRefunded?: number | null; pricePerImage?: number;
};

export const notDeleted = isNull(results.deletedAt);

export const feedRowColumns = {
  result: results,
  prompt: sql<string>`left(${generations.prompt}, ${CARD_PROMPT_LENGTH})`,
  modelId: generations.modelId,
  transparent: sql<boolean>`coalesce(${generations.params}->>'background' = 'transparent', false)`,
  upscaleFactor: sql<number | null>`(${generations.params}->'upscale'->>'factor')::int`,
  upscaleLevel: sql<string | null>`${generations.params}->'upscale'->>'level'`,
  sourceResultId: generations.sourceResultId,
  brushEdit: sql<boolean>`(${generations.params}->'edit') is not null`,
  pricePerImage: generations.pricePerImage,
  variantRefunded: sql<number | null>`CASE
    WHEN ${results.status} = 'failed' AND ${generations.pricePerImage} > 0
      AND EXISTS (SELECT 1 FROM credit_operations ch WHERE ch.generation_id = ${results.generationId} AND ch.kind = 'charge' AND ch.expiring_amount < 0)
    THEN coalesce((SELECT co.amount FROM credit_operations co WHERE co.generation_id = ${results.generationId} AND co.variant_index = ${results.variantIndex} AND co.kind = 'refund' AND (co.reason IS NULL OR co.reason <> ${ACTUAL_COST_REFUND}) LIMIT 1), 0)
    ELSE NULL
  END`,
};

function variantFailureOptions(row: Pick<FeedRow, "variantRefunded" | "pricePerImage">) {
  const refunded = row.variantRefunded;
  if (refunded == null) return undefined;
  if (refunded === 0) return { refunded: 0 };
  if (row.pricePerImage !== undefined && refunded > 0 && refunded < row.pricePerImage) {
    return { partialExpired: true };
  }
  return { refunded };
}

function originalFormatOf(key: string | null) {
  const ext = /\.([a-z0-9]+)$/.exec(key ?? "")?.[1];
  return ext && ext in ORIGINAL_FORMATS ? ORIGINAL_FORMATS[ext as keyof typeof ORIGINAL_FORMATS] : undefined;
}

export function toFeedItem(config: Config, row: FeedRow, _now: Date): FeedItem {
  const { result } = row;
  const url = (key: string | null) => (result.status === "ready" && key ? studioFileUrl(key) : null);
  const common = {
    id: result.id, generationId: result.generationId, status: result.status,
    width: result.width, height: result.height, thumbhash: result.thumbhash,
    thumbUrl: url(result.thumbKey), previewUrl: url(result.previewKey),
    ...(result.status === "ready" && result.middleKey ? { middleUrl: studioFileUrl(result.middleKey) } : {}),
    isFavorite: result.isFavorite, modelId: row.modelId, prompt: row.prompt.slice(0, CARD_PROMPT_LENGTH),
    failure: result.status === "failed" ? {
      code: result.failureCode ?? "unknown",
      message: isImageEdit(row) && !isBackgroundRemoval(row)
        ? EDIT_SAVE_FAILED
        : failureMessage(result.failureCode ?? "unknown", result.kind, variantFailureOptions(row)),
    } : null,
    createdAt: result.createdAt.toISOString(),
  };
  if (result.kind === "image") {
    const svgUrl = result.originalKey?.endsWith(".svg") ? url(result.originalKey) : null;
    const upscale = row.upscaleFactor != null
      ? { factor: row.upscaleFactor, ...(isUpscaleLevel(row.upscaleLevel) ? { level: row.upscaleLevel } : {}), upscalerId: row.modelId, sourceResultId: row.sourceResultId ?? null }
      : null;
    const originalFormat = originalFormatOf(result.originalKey);
    return {
      ...common, kind: "image",
      ...(originalFormat ? { originalFormat } : {}),
      ...(svgUrl ? { svgUrl } : {}),
      ...(row.transparent ? { transparent: true as const } : {}),
      ...(result.originalKey?.endsWith(".gif") ? { animated: true as const } : {}),
      ...(upscale ? { upscale } : {}),
      ...(row.brushEdit ? { brushEdit: true as const } : {}),
    };
  }
  const fileExpired = result.fileExpiredAt !== null;
  const videoExpiresAt = result.status === "ready" && !fileExpired && config.videoRetentionDays > 0
    ? new Date((result.readyAt ?? result.createdAt).getTime() + config.videoRetentionDays * DAY_MS).toISOString()
    : null;
  return {
    ...common, kind: "video", durationMs: result.durationMs, hasAudio: result.hasAudio,
    clipUrl: fileExpired ? null : url(result.clipKey), videoUrl: fileExpired ? null : url(result.originalKey),
    lastFrameReady: result.status === "ready" && result.lastFrameKey !== null, fileExpired, videoExpiresAt,
  };
}

type FeedDeps = Pick<AppDeps, "db" | "config" | "clock">;
const baseQuery = (db: Db) => db.select(feedRowColumns).from(results).innerJoin(generations, eq(results.generationId, generations.id));
const mapRows = (deps: FeedDeps, rows: FeedRow[]) => { const now = deps.clock.now(); return rows.map((r) => toFeedItem(deps.config, r, now)); };

export const selectFeedRows = (db: Db, userId: string, options: { cursor?: string; limit: number; where?: SQL }): Promise<FeedRow[]> =>
  baseQuery(db)
    .where(and(eq(results.userId, userId), notDeleted, options.cursor ? lt(results.id, options.cursor) : undefined, options.where))
    .orderBy(desc(results.id))
    .limit(options.limit);

export async function feedPage(deps: FeedDeps, userId: string, options: { cursor?: string; limit: number; where?: SQL }): Promise<FeedPage> {
  const rows = await selectFeedRows(deps.db, userId, { ...options, limit: options.limit + 1 });
  const page = rows.slice(0, options.limit);
  return { items: mapRows(deps, page), nextCursor: rows.length > options.limit ? page[page.length - 1]!.result.id : null };
}

export async function feedItemsByIds(deps: FeedDeps, ids: string[]): Promise<FeedItem[]> {
  if (!ids.length) return [];
  return mapRows(deps, await baseQuery(deps.db).where(inArray(results.id, ids)).orderBy(results.variantIndex));
}

export async function feedItemsOfGeneration(deps: FeedDeps, generationId: string): Promise<FeedItem[]> {
  return mapRows(deps, await baseQuery(deps.db).where(and(eq(results.generationId, generationId), notDeleted)).orderBy(results.variantIndex));
}

export async function liveFeedItem(deps: FeedDeps, userId: string, resultId: string): Promise<FeedItem | null> {
  const [row] = await baseQuery(deps.db).where(and(eq(results.id, resultId), eq(results.userId, userId), notDeleted));
  return row ? toFeedItem(deps.config, row, deps.clock.now()) : null;
}

export async function upscalesOfGeneration(deps: FeedDeps, userId: string, generationId: string): Promise<FeedItem[]> {
  const sources = deps.db.select({ id: results.id }).from(results).where(eq(results.generationId, generationId));
  return mapRows(deps, await baseQuery(deps.db).where(and(eq(results.userId, userId), notDeleted, inArray(generations.sourceResultId, sources))).orderBy(desc(results.id)));
}
