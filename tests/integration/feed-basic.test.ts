import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { results } from "@server/db/schema";
import { feedPageSchema } from "@shared/api/feed";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function setup() {
  const db = testDb.current.db;
  const { app } = createTestApp(db);
  const me = await loginAs(db, { balance: 100_000 });
  const launch = async (patch: Parameters<typeof launchBody>[0] = {}, session = me) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody(patch)));
    expect(response.status).toBe(201);
    return response.json();
  };
  const feed = async (query = "", session = me) => {
    const response = await app.request(`/api/feed${query}`, { headers: session.headers });
    expect(response.status).toBe(200);
    return feedPageSchema.parse(await response.json());
  };
  return { db, app, me, launch, feed };
}

describe("GET /api/feed?tab=all", () => {
  it("только свои, от новых к старым; pending с размерами; failed с причиной", async () => {
    const { db, me, launch, feed } = await setup();
    const stranger = await loginAs(db, { balance: 10_000 });
    const older = await launch({ count: 2, aspect: "16:9" });
    await launch({ count: 1 }, stranger);
    const newer = await launch({ count: 1, aspect: "3:4" });
    await db
      .update(results)
      .set({ status: "failed", failureCode: "content_rejected" })
      .where(eq(results.id, older.results[0].id));

    const page = await feed("?tab=all");
    expect(page.items.map((i) => i.id)).toEqual([
      newer.results[0].id,
      ...[...older.results.map((r: { id: string }) => r.id)].reverse(),
    ]);
    expect(page.nextCursor).toBeNull();

    const pending = page.items[0]!;
    expect(pending).toMatchObject({ status: "pending", kind: "image", thumbUrl: null, previewUrl: null, failure: null });
    expect(pending.height).toBeGreaterThan(pending.width);
    expect(pending.prompt).toBe("яблоко на столе");
    expect(pending.modelId).toBe("gpt-image-2.5-flare");

    const failed = page.items.find((i) => i.id === older.results[0].id)!;
    expect(failed.status).toBe("failed");
    expect(failed.width).toBeGreaterThan(failed.height);
    expect(failed.failure).toEqual({ code: "content_rejected", message: expect.stringMatching(/правил/) });
    expect(me.user.id).toBeTruthy();
  });

  it("ready несёт постоянные ссылки студии на превью и миниатюру", async () => {
    const { db, launch, feed } = await setup();
    const created = await launch({ count: 1 });
    await db
      .update(results)
      .set({ status: "ready", thumbKey: "u/x/thumb/a.webp", previewKey: "u/x/preview/a.webp", thumbhash: "abc" })
      .where(eq(results.id, created.results[0].id));
    const [item] = (await feed()).items;
    expect(item).toMatchObject({ status: "ready", thumbhash: "abc" });
    expect(item!.thumbUrl).toBe("/files/u/x/thumb/a.webp");
    expect(item!.previewUrl).toBe("/files/u/x/preview/a.webp");
    expect(item).not.toHaveProperty("middleUrl");
  });

  it("у работы со средним размером — ссылка и на него", async () => {
    const { db, launch, feed } = await setup();
    const created = await launch({ count: 1 });
    await db
      .update(results)
      .set({ status: "ready", thumbKey: "u/x/thumb/a.webp", middleKey: "u/x/middle/a.webp", previewKey: "u/x/preview/a.webp", thumbhash: "abc" })
      .where(eq(results.id, created.results[0].id));
    const [item] = (await feed()).items;
    expect(item!.middleUrl).toBe("/files/u/x/middle/a.webp");
  });

  it("курсор по id, limit по умолчанию 40", async () => {
    const { launch, feed } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.unshift(...(await launch({ count: 4 })).results.map((r: { id: string }) => r.id).reverse());

    const first = await feed();
    expect(first.items).toHaveLength(40);
    expect(first.items.map((i) => i.id)).toEqual(ids.slice(0, 40));
    expect(first.nextCursor).toBe(ids[39]);

    const second = await feed(`?tab=all&cursor=${first.nextCursor}`);
    expect(second.items.map((i) => i.id)).toEqual(ids.slice(40));
    expect(second.nextCursor).toBeNull();

    const small = await feed("?limit=5");
    expect(small.items).toHaveLength(5);
    expect(small.nextCursor).toBe(ids[4]);
  });

  it("bootstrap отдаёт ту же первую страницу", async () => {
    const { app, me, launch } = await setup();
    const created = await launch({ count: 2 });
    const response = await app.request("/api/bootstrap", { headers: me.headers });
    const json = await response.json();
    expect(json.feed.items.slice(0, 2).map((i: { id: string }) => i.id)).toEqual(
      created.results.map((r: { id: string }) => r.id).reverse(),
    );
  });

  it("неверные параметры → 422", async () => {
    const { app, me } = await setup();
    for (const query of ["?tab=video", "?limit=0", "?limit=500", "?cursor="]) {
      const response = await app.request(`/api/feed${query}`, { headers: me.headers });
      expect(response.status, query).toBe(422);
    }
  });

  it("чужие результаты не попадают даже по курсору", async () => {
    const { db, launch, feed } = await setup();
    const stranger = await loginAs(db, { balance: 10_000 });
    const theirs = await launch({ count: 2 }, stranger);
    const mine = await feed();
    const strangerIds = theirs.results.map((r: { id: string }) => r.id);
    expect(mine.items.some((i) => strangerIds.includes(i.id))).toBe(false);
    const rows = await db.select().from(results).where(inArray(results.id, strangerIds));
    expect(rows).toHaveLength(2);
  });
});
