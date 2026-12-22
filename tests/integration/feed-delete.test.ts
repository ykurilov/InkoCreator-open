import { eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { results } from "@server/db/schema";
import { saveResultImage } from "@server/files";
import { feedCountsSchema, feedItemSchema, feedPageSchema, resultNeighborsSchema } from "@shared/api/feed";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Удаление своей работы: мягкое (пометка deleted_at), «Вернуть» снимает пометку. Удалённая пропадает из ленты,
// вкладок, счётчиков, соседей, выдачи по id и не становится референсом. Чужую удалить нельзя.

const testDb = useTestDatabase();

async function setup() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const me = await loginAs(db, { balance: 100_000 });
  const stranger = await loginAs(db, { balance: 100_000 });

  const readyResult = async (session = me) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    expect(response.status).toBe(201);
    const id: string = (await response.json()).results[0].id;
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#c84" } }).png().toBuffer();
    const saved = await saveResultImage(deps.config, { userId: session.user.id, resultId: id, data: png });
    await db
      .update(results)
      .set({
        status: "ready",
        originalKey: saved.originalKey,
        previewKey: saved.previewKey,
        thumbKey: saved.thumbKey,
        mime: saved.mime,
        bytes: saved.bytes,
        thumbhash: saved.thumbhash,
      })
      .where(eq(results.id, id));
    return id;
  };
  const request = (path: string, method = "GET", session = me) => app.request(path, { method, headers: session.headers });
  const feedIds = async (tab: string) =>
    feedPageSchema.parse(await (await request(`/api/feed?tab=${tab}`)).json()).items.map((item) => item.id);
  const counts = async () => feedCountsSchema.parse(await (await request("/api/feed/counts")).json());
  return { db, app, deps, me, stranger, readyResult, request, feedIds, counts };
}

describe("DELETE /api/results/:id", () => {
  it("помечает работу удалённой: её нет в ленте, вкладках, счётчиках и по id; файлы и кредиты не трогаются", async () => {
    const { db, deps, me, readyResult, request, feedIds, counts } = await setup();
    const kept = await readyResult();
    const gone = await readyResult();
    await request(`/api/results/${gone}/favorite`, "PUT");
    const events: unknown[] = [];
    deps.bus.subscribe(me.user.id, (event) => events.push(event));

    const response = await request(`/api/results/${gone}`, "DELETE");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });

    const [row] = await db.select().from(results).where(eq(results.id, gone));
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(row!.originalKey).not.toBeNull();

    expect(await feedIds("all")).toEqual([kept]);
    expect(await feedIds("images")).toEqual([kept]);
    expect(await feedIds("favorites")).toEqual([]);
    expect(await counts()).toEqual({ all: 1, images: 1, videos: 0, favorites: 0 });

    for (const [path, method] of [
      [`/api/results/${gone}`, "GET"],
      [`/api/results/${gone}/download`, "GET"],
      [`/api/results/${gone}/favorite`, "PUT"],
      [`/api/results/${gone}/neighbors?tab=all`, "GET"],
      [`/api/results/${gone}`, "DELETE"],
    ] as const) {
      expect((await request(path, method)).status, `${method} ${path}`).toBe(404);
    }
    expect(events).toContainEqual({ type: "result-deleted", data: { id: gone } });
  });

  it("удалённую работу не взять референсом", async () => {
    const { me, app, readyResult, request } = await setup();
    const gone = await readyResult();
    await request(`/api/results/${gone}`, "DELETE");
    const response = await app.request("/api/references/from-result", jsonRequest(me.headers, { resultId: gone }));
    expect(response.status).toBe(404);
  });

  it("соседи в просмотре перешагивают удалённую", async () => {
    const { readyResult, request } = await setup();
    const oldest = await readyResult();
    const middle = await readyResult();
    const newest = await readyResult();
    await request(`/api/results/${middle}`, "DELETE");
    const json = resultNeighborsSchema.parse(await (await request(`/api/results/${newest}/neighbors?tab=all`)).json());
    expect(json.next?.id).toBe(oldest);
  });

  it("работу «в работе» не удалить", async () => {
    const { app, me, db, request } = await setup();
    const launched = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })));
    const id: string = (await launched.json()).results[0].id;
    expect((await request(`/api/results/${id}`, "DELETE")).status).toBe(422);
    const [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.deletedAt).toBeNull();
  });
});

describe("POST /api/results/:id/restore", () => {
  it("«Вернуть» снимает пометку: работа снова в ленте, избранном и счётчиках, событие result-restored", async () => {
    const { db, deps, me, readyResult, request, feedIds, counts } = await setup();
    const id = await readyResult();
    await request(`/api/results/${id}/favorite`, "PUT");
    await request(`/api/results/${id}`, "DELETE");
    const events: unknown[] = [];
    deps.bus.subscribe(me.user.id, (event) => events.push(event));

    const response = await request(`/api/results/${id}/restore`, "POST");
    expect(response.status).toBe(200);
    expect(feedItemSchema.parse(await response.json())).toMatchObject({ id, status: "ready", isFavorite: true });

    const [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.deletedAt).toBeNull();
    expect(await feedIds("all")).toEqual([id]);
    expect(await feedIds("favorites")).toEqual([id]);
    expect(await counts()).toEqual({ all: 1, images: 1, videos: 0, favorites: 1 });
    expect((await request(`/api/results/${id}`)).status).toBe(200);
    expect(events).toContainEqual({ type: "result-restored", data: expect.objectContaining({ id }) });
  });

  it("неудалённую работу «Вернуть» не ломает", async () => {
    const { readyResult, request } = await setup();
    const id = await readyResult();
    expect((await request(`/api/results/${id}/restore`, "POST")).status).toBe(200);
  });
});

describe("чужая работа", () => {
  it("DELETE и restore → 404, пометка не меняется", async () => {
    const { db, stranger, readyResult, request } = await setup();
    const theirs = await readyResult(stranger);
    expect((await request(`/api/results/${theirs}`, "DELETE")).status).toBe(404);
    let [row] = await db.select().from(results).where(eq(results.id, theirs));
    expect(row!.deletedAt).toBeNull();

    await request(`/api/results/${theirs}`, "DELETE", stranger);
    expect((await request(`/api/results/${theirs}/restore`, "POST")).status).toBe(404);
    [row] = await db.select().from(results).where(eq(results.id, theirs));
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect((await request("/api/results/not-a-uuid", "DELETE")).status).toBe(404);
  });
});
