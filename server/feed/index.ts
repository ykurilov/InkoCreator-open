import { z } from "zod";
import { pageQuerySchema } from "@shared/api/common";
import { feedTabSchema, type FeedPage } from "@shared/api/feed";
import * as access from "../access/index.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { feedPage } from "./items.ts";
import { createDeletedResultsPurge, type DeletedResultsPurge } from "./purge.ts";
import * as resultActions from "./results.ts";
import * as tabs from "./tabs.ts";

// Модуль feed: лента, вкладки, избранное, соседи. Базовая выдача — S4 (items.ts, здесь),
// действия с результатом и соседи — S6 (results.ts), вкладки «Изображения» и «Избранное» — S7 (tabs.ts).
// Окончательное удаление работ после срока — purge.ts, фоном раз в сутки.

export { feedItemsByIds, feedItemsOfGeneration, liveFeedItem, notDeleted, toFeedItem, upscalesOfGeneration, type FeedRow } from "./items.ts";
export { expireOldVideos, purgeCutoff, videoExpirationCutoff } from "./purge.ts";
export { deleteResult, restoreResult, setFavorite } from "./results.ts";

let purge: DeletedResultsPurge | null = null;

/** Запустить уборку удалённых работ по расписанию. */
export function start(deps: AppDeps): void {
  purge = createDeletedResultsPurge(deps);
  purge.start();
}

/** Остановить уборку: начатая работа дотирается, новые не начинаются. */
export async function stop(): Promise<void> {
  const stopping = purge;
  purge = null;
  await stopping?.stop();
}

export const FEED_PAGE_SIZE = 40;

/** Первая страница вкладки «Все» для bootstrap. */
export async function firstPage(deps: AppDeps, userId: string): Promise<FeedPage> {
  return feedPage(deps, userId, { limit: FEED_PAGE_SIZE });
}

const feedQuerySchema = pageQuerySchema.extend({
  tab: feedTabSchema.default("all"),
  limit: z.coerce.number().int().min(1).max(100).default(FEED_PAGE_SIZE),
});
const allTabCursorSchema = z.uuid();

export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/feed", access.requireUser(deps), async (c) => {
    const query = feedQuerySchema.parse(c.req.query());
    const { tab } = query;
    if (tab !== "all") return c.json(await tabs.listTab(deps, c.var.user.id, { ...query, tab }));
    const cursor = query.cursor === undefined ? undefined : allTabCursorSchema.parse(query.cursor);
    return c.json(await feedPage(deps, c.var.user.id, { cursor, limit: query.limit }));
  });
  resultActions.routes(app, deps);
  tabs.routes(app, deps);
};
