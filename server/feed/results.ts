// Действия с одним результатом: просмотр, избранное, скачивание, соседи, удаление и «Вернуть».
import path from "node:path";
import { and, asc, desc, eq, gt, gte, isNull, lt, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { neighborsQuerySchema, type FeedItem, type FeedTab, type ResultNeighbors } from "@shared/api/feed";
import * as access from "../access/index.ts";
import { generations, results } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { hasJpegCopy, isPhotosReady, jpegCopyKey, makeJpegCopy, readFile, streamFile, toPhotoCopy } from "../files/index.ts";
import { invalid, notFound, videoExpired } from "../http/errors.ts";
import { feedItemsByIds, feedRowColumns, notDeleted, toFeedItem, type ResultRow } from "./items.ts";
import { purgeCutoff } from "./purge.ts";

const resultIdSchema = z.uuid();
const downloadQuerySchema = z.object({ format: z.enum(["jpeg"]).optional() });
const restorable = (deps: AppDeps) => or(isNull(results.deletedAt), gte(results.deletedAt, purgeCutoff(deps)));

async function ownResult(deps: AppDeps, userId: string, id: string, withDeleted = false): Promise<ResultRow> {
  if (!resultIdSchema.safeParse(id).success) throw notFound();
  const [row] = await deps.db.select().from(results).where(and(eq(results.id, id), eq(results.userId, userId), withDeleted ? restorable(deps) : notDeleted));
  if (!row) throw notFound();
  return row;
}

export async function deleteResult(deps: AppDeps, userId: string, id: string): Promise<void> {
  const result = await ownResult(deps, userId, id);
  if (result.status === "pending") throw invalid([{ path: "id", message: "Работа ещё создаётся. Дождитесь её и попробуйте снова" }]);
  await deps.db.update(results).set({ deletedAt: deps.clock.now() }).where(eq(results.id, id));
  deps.bus.publish(userId, { type: "result-deleted", data: { id } });
}

export async function restoreResult(deps: AppDeps, userId: string, id: string): Promise<FeedItem> {
  const result = await ownResult(deps, userId, id, true);
  if (result.deletedAt) {
    const restored = await deps.db.update(results).set({ deletedAt: null }).where(and(eq(results.id, id), restorable(deps))).returning({ id: results.id });
    if (!restored.length) throw notFound();
  }
  const [item] = await feedItemsByIds(deps, [id]);
  deps.bus.publish(userId, { type: "result-restored", data: item! });
  return item!;
}

export async function setFavorite(deps: AppDeps, userId: string, id: string, value: boolean): Promise<void> {
  const result = await ownResult(deps, userId, id);
  if (value && result.status !== "ready") throw invalid([{ path: "id", message: "В избранное можно добавить только готовую работу" }]);
  if (result.isFavorite !== value) {
    await deps.db.update(results).set({ isFavorite: value, favoritedAt: value ? deps.clock.now() : null }).where(eq(results.id, id));
  }
  for (const item of await feedItemsByIds(deps, [id])) deps.bus.publish(userId, { type: "result", data: item });
}

function tabOrder(tab: FeedTab, current: ResultRow): { where?: SQL; newer: SQL; older: SQL; newest: SQL[]; oldest: SQL[] } {
  if (tab === "favorites") {
    const at = current.favoritedAt ?? new Date(0);
    return {
      where: eq(results.isFavorite, true),
      newer: or(gt(results.favoritedAt, at), and(eq(results.favoritedAt, at), gt(results.id, current.id)))!,
      older: or(lt(results.favoritedAt, at), and(eq(results.favoritedAt, at), lt(results.id, current.id)))!,
      newest: [desc(results.favoritedAt), desc(results.id)],
      oldest: [asc(results.favoritedAt), asc(results.id)],
    };
  }
  return {
    where: tab === "images" ? eq(results.kind, "image") : tab === "videos" ? eq(results.kind, "video") : undefined,
    newer: gt(results.id, current.id), older: lt(results.id, current.id),
    newest: [desc(results.id)], oldest: [asc(results.id)],
  };
}

async function neighbors(deps: AppDeps, userId: string, id: string, tab: FeedTab): Promise<ResultNeighbors> {
  const current = await ownResult(deps, userId, id);
  const order = tabOrder(tab, current), now = deps.clock.now();
  const nearest = async (side: SQL, orderBy: SQL[]): Promise<FeedItem | null> => {
    const [row] = await deps.db
      .select(feedRowColumns)
      .from(results)
      .innerJoin(generations, eq(results.generationId, generations.id))
      .where(and(eq(results.userId, userId), eq(results.status, "ready"), notDeleted, order.where, side))
      .orderBy(...orderBy)
      .limit(1);
    return row ? toFeedItem(deps.config, row, now) : null;
  };
  const [prev, next] = await Promise.all([nearest(order.newer, order.oldest), nearest(order.older, order.newest)]);
  return { prev, next };
}

const attachment = (result: ResultRow, ext: string) => ({
  "Content-Disposition": `attachment; filename="inkocreator-${result.createdAt.toISOString().slice(0, 10)}-${result.id}${ext}"`,
  "Cache-Control": "private, no-store",
});

async function photoCopyResponse(deps: AppDeps, result: ResultRow, originalKey: string): Promise<Response | null> {
  if (result.mime && isPhotosReady(result.mime)) return null;
  const file = await readFile(deps.config, originalKey);
  if (!file) throw notFound();
  if (isPhotosReady(file.mime)) return null;
  const copy = await toPhotoCopy(file.data, file.mime);
  return new Response(new Uint8Array(copy.data), { headers: { "Content-Type": copy.mime, "Content-Length": String(copy.data.length), ...attachment(result, copy.ext) } });
}

async function jpegCopyResponse(deps: AppDeps, result: ResultRow, originalKey: string, range: string | undefined): Promise<Response | null> {
  const headers = attachment(result, ".jpg");
  const stored = await streamFile(deps.config, jpegCopyKey(originalKey), range, headers);
  if (stored.status !== 404) return stored;
  const copy = await makeJpegCopy(deps.config, originalKey, result.width * result.height);
  if (!copy) return null;
  return new Response(new Uint8Array(copy), { headers: { "Content-Type": "image/jpeg", "Content-Length": String(copy.length), "Accept-Ranges": "bytes", ...headers } });
}

export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/results/:id", access.requireUser(deps), async (c) => {
    const result = await ownResult(deps, c.var.user.id, c.req.param("id"));
    return c.json((await feedItemsByIds(deps, [result.id]))[0]!);
  });

  app.delete("/api/results/:id", access.requireUser(deps), async (c) => {
    await deleteResult(deps, c.var.user.id, c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.post("/api/results/:id/restore", access.requireUser(deps), async (c) => c.json(await restoreResult(deps, c.var.user.id, c.req.param("id"))));

  app.put("/api/results/:id/favorite", access.requireUser(deps), async (c) => {
    await setFavorite(deps, c.var.user.id, c.req.param("id"), true);
    return c.json({ isFavorite: true });
  });

  app.delete("/api/results/:id/favorite", access.requireUser(deps), async (c) => {
    await setFavorite(deps, c.var.user.id, c.req.param("id"), false);
    return c.json({ isFavorite: false });
  });

  app.get("/api/results/:id/download", access.requireUser(deps), async (c) => {
    const result = await ownResult(deps, c.var.user.id, c.req.param("id"));
    if (result.fileExpiredAt !== null) throw videoExpired();
    if (result.status !== "ready" || !result.originalKey) throw notFound();
    const { format } = downloadQuerySchema.parse(c.req.query());
    if (format === "jpeg" && hasJpegCopy(result.originalKey, result)) {
      const copy = await jpegCopyResponse(deps, result, result.originalKey, c.req.header("Range"));
      if (copy) return copy;
    }
    if (c.req.query("for") === "photos") {
      const copy = await photoCopyResponse(deps, result, result.originalKey);
      if (copy) return copy;
    }
    const file = await streamFile(deps.config, result.originalKey, c.req.header("Range"), attachment(result, path.extname(result.originalKey)));
    if (file.status === 404) throw notFound();
    return file;
  });

  app.get("/api/results/:id/neighbors", access.requireUser(deps), async (c) => {
    const { tab } = neighborsQuerySchema.parse(c.req.query());
    return c.json(await neighbors(deps, c.var.user.id, c.req.param("id"), tab));
  });
};
