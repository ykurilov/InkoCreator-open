// Вкладки «Изображения», «Видео», «Избранное» и счётчики готовых работ.
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { FeedCounts, FeedPage, FeedTab } from "@shared/api/feed";
import * as access from "../access/index.ts";
import { generations, results } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { feedPage, feedRowColumns, notDeleted, toFeedItem } from "./items.ts";

const imagesCursorSchema = z.uuid();
const favoritesCursorSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?\|[0-9a-f-]{36}$/i)
  .transform((value) => {
    const [favoritedAt, id] = value.split("|") as [string, string];
    return { favoritedAt, id: z.uuid().parse(id) };
  });

async function favoritesPage(deps: Pick<AppDeps, "db" | "config" | "clock">, userId: string, options: { cursor?: string; limit: number; where?: SQL }): Promise<FeedPage> {
  const cursor = options.cursor === undefined ? undefined : favoritesCursorSchema.parse(options.cursor);
  const rows = await deps.db
    .select({ ...feedRowColumns, favoritedAtText: sql<string>`${results.favoritedAt}::text` })
    .from(results)
    .innerJoin(generations, eq(results.generationId, generations.id))
    .where(and(
      eq(results.userId, userId), notDeleted, eq(results.isFavorite, true),
      cursor ? sql`(${results.favoritedAt}, ${results.id}) < (${cursor.favoritedAt}::timestamptz, ${cursor.id}::uuid)` : undefined,
      options.where,
    ))
    .orderBy(desc(results.favoritedAt), desc(results.id))
    .limit(options.limit + 1);
  const page = rows.slice(0, options.limit), last = page.at(-1), now = deps.clock.now();
  return {
    items: page.map((row) => toFeedItem(deps.config, row, now)),
    nextCursor: rows.length > options.limit && last ? `${last.favoritedAtText}|${last.result.id}` : null,
  };
}

export async function listTab(deps: AppDeps, userId: string, query: { tab: Exclude<FeedTab, "all">; cursor?: string; limit: number; where?: SQL }): Promise<FeedPage> {
  if (query.tab === "favorites") return favoritesPage(deps, userId, query);
  const cursor = query.cursor === undefined ? undefined : imagesCursorSchema.parse(query.cursor);
  return feedPage(deps, userId, { cursor, limit: query.limit, where: and(eq(results.kind, query.tab === "videos" ? "video" : "image"), query.where) });
}

export async function countReady(deps: Pick<AppDeps, "db">, userId: string): Promise<FeedCounts> {
  const [row] = await deps.db
    .select({
      all: sql<number>`count(*)::int`,
      images: sql<number>`(count(*) filter (where ${results.kind} = 'image'))::int`,
      videos: sql<number>`(count(*) filter (where ${results.kind} = 'video'))::int`,
      favorites: sql<number>`(count(*) filter (where ${results.isFavorite}))::int`,
    })
    .from(results)
    .where(and(eq(results.userId, userId), eq(results.status, "ready"), notDeleted));
  return row ?? { all: 0, images: 0, videos: 0, favorites: 0 };
}

export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/feed/counts", access.requireUser(deps), async (c) => c.json(await countReady(deps, c.var.user.id)));
};
