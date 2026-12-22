import { eq, inArray, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { generations, results } from "@server/db/schema";
import { feedCountsSchema, feedPageSchema, type FeedItem } from "@shared/api/feed";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function setup() {
  const db = testDb.current.db;
  const { app } = createTestApp(db);
  const me = await loginAs(db, { balance: 1_000_000 });
  const launch = async (session = me, count = 1) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count })));
    expect(response.status).toBe(201);
    return (await response.json()).results.map((r: { id: string }) => r.id) as string[];
  };
  const launchVideo = async (session = me, count = 1) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, videoLaunchBody({ count })));
    expect(response.status).toBe(201);
    return (await response.json()).results.map((r: { id: string }) => r.id) as string[];
  };
  const request = (query: string, session = me) => app.request(`/api/feed${query}`, { headers: session.headers });
  const feed = async (query: string, session = me) => {
    const response = await request(query, session);
    expect(response.status).toBe(200);
    return feedPageSchema.parse(await response.json());
  };
  /** Все страницы вкладки по курсорам. */
  const walk = async (tab: string, limit: number) => {
    const pages: FeedItem[][] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof feed>> = await feed(`?tab=${tab}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      pages.push(page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return pages;
  };
  const favorite = (id: string, at: string) =>
    db.update(results).set({ isFavorite: true, favoritedAt: new Date(at) }).where(eq(results.id, id));
  return { db, me, launch, launchVideo, feed, request, walk, favorite };
}

describe("GET /api/feed?tab=images", () => {
  it("только изображения пользователя, от новых к старым, курсор не теряет и не повторяет", async () => {
    const { db, launch, feed, walk } = await setup();
    const stranger = await loginAs(db, { balance: 100_000 });
    const mine: string[] = [];
    for (let i = 0; i < 5; i++) mine.unshift(...(await launch(undefined, 2)).reverse());
    await launch(stranger, 2);

    const pages = await walk("images", 4);
    expect(pages.map((p) => p.length)).toEqual([4, 4, 2]);
    expect(pages.flat().map((i) => i.id)).toEqual(mine);
    expect(pages.flat().every((i) => i.kind === "image")).toBe(true);
    expect((await feed("?tab=images")).nextCursor).toBeNull();
  });

  it("limit по умолчанию 40", async () => {
    const { launch, feed } = await setup();
    for (let i = 0; i < 11; i++) await launch(undefined, 4);
    const first = await feed("?tab=images");
    expect(first.items).toHaveLength(40);
    expect(first.nextCursor).not.toBeNull();
    expect((await feed(`?tab=images&cursor=${first.nextCursor}`)).items).toHaveLength(4);
  });

  it("неверный курсор — 422", async () => {
    const { request } = await setup();
    expect((await request("?tab=images&cursor=oops")).status).toBe(422);
  });
});

describe("GET /api/feed?tab=videos", () => {
  it("только видео пользователя, от новых к старым, курсор не теряет и не повторяет; «Все» — вперемешку", async () => {
    const { db, launch, launchVideo, feed, walk } = await setup();
    const stranger = await loginAs(db, { balance: 100_000 });
    const videos: string[] = [];
    const everything: string[] = [];
    for (let i = 0; i < 5; i++) {
      const images = (await launch(undefined, 2)).reverse();
      const clips = (await launchVideo(undefined, 2)).reverse();
      videos.unshift(...clips);
      everything.unshift(...clips, ...images);
    }
    await launchVideo(stranger, 2);

    const pages = await walk("videos", 4);
    expect(pages.map((p) => p.length)).toEqual([4, 4, 2]);
    expect(pages.flat().map((i) => i.id)).toEqual(videos);
    expect(pages.flat().every((i) => i.kind === "video")).toBe(true);
    expect((await feed("?tab=videos")).nextCursor).toBeNull();

    // «Все» — картинки и видео в одном порядке по времени.
    const all = await feed("?tab=all&limit=40");
    expect(all.items.map((i) => i.id)).toEqual(everything);
    expect(new Set(all.items.map((i) => i.kind))).toEqual(new Set(["image", "video"]));
  });

  it("вкладка «Изображения» видео не показывает", async () => {
    const { launch, launchVideo, feed } = await setup();
    const [image] = await launch(undefined, 1);
    await launchVideo(undefined, 2);
    expect((await feed("?tab=images")).items.map((i) => i.id)).toEqual([image]);
  });

  it("неверный курсор — 422", async () => {
    const { request } = await setup();
    expect((await request("?tab=videos&cursor=oops")).status).toBe(422);
  });
});

describe("GET /api/feed?tab=favorites", () => {
  it("только избранное, по времени добавления: последнее добавленное — первым", async () => {
    const { launch, feed, favorite } = await setup();
    const [a, b, c, d] = [...(await launch(undefined, 4))].reverse() as [string, string, string, string];
    await favorite(a, "2026-10-01T10:00:00Z");
    await favorite(c, "2026-10-03T10:00:00Z");
    await favorite(b, "2026-10-02T10:00:00Z");

    const page = await feed("?tab=favorites");
    expect(page.items.map((i) => i.id)).toEqual([c, b, a]);
    expect(page.items.every((i) => i.isFavorite)).toBe(true);
    expect(page.items.map((i) => i.id)).not.toContain(d);
  });

  it("курсор на пару (favorited_at, id): одинаковое время и микросекунды не ломают границу порций", async () => {
    const { db, launch, feed, walk, favorite } = await setup();
    const ids = await launch(undefined, 4);
    const more = await launch(undefined, 4);
    const all = [...ids, ...more];
    // Шесть с одним временем, два — с разницей в микросекунду (JS Date их не передаёт).
    for (const id of all.slice(0, 6)) await favorite(id, "2026-10-05T12:00:00Z");
    await db.execute(
      sql`update results set favorited_at = timestamptz '2026-10-05 12:00:00.000500+00', is_favorite = true where id = ${all[6]}`,
    );
    await db.execute(
      sql`update results set favorited_at = timestamptz '2026-10-05 12:00:00.000900+00', is_favorite = true where id = ${all[7]}`,
    );

    const pages = await walk("favorites", 3);
    const walked = pages.flat().map((i) => i.id);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 2]);
    expect(new Set(walked).size).toBe(8);
    expect(walked.slice(0, 2)).toEqual([all[7], all[6]]);
    // Внутри одного времени — по id от новых к старым.
    expect(walked.slice(2)).toEqual(all.slice(0, 6).sort().reverse());
    expect((await feed("?tab=favorites&limit=8")).nextCursor).toBeNull();
  });

  it("чужие результаты не видны; сняли сердечко — пропало", async () => {
    const { db, me, launch, feed, favorite } = await setup();
    const stranger = await loginAs(db, { balance: 100_000 });
    const [mine] = await launch(me);
    const [theirs] = await launch(stranger);
    await favorite(mine!, "2026-10-01T10:00:00Z");
    await favorite(theirs!, "2026-10-02T10:00:00Z");
    expect((await feed("?tab=favorites")).items.map((i) => i.id)).toEqual([mine]);
    await db.update(results).set({ isFavorite: false, favoritedAt: null }).where(eq(results.id, mine!));
    expect((await feed("?tab=favorites")).items).toEqual([]);
  });

  it("неверный курсор — 422", async () => {
    const { request } = await setup();
    expect((await request("?tab=favorites&cursor=nope")).status).toBe(422);
  });
});

describe("GET /api/feed/counts", () => {
  it("считает только готовые работы пользователя: всё, картинки, видео, избранное", async () => {
    const { db, me, launch, launchVideo, favorite, request } = await setup();
    const stranger = await loginAs(db, { balance: 100_000 });
    const images = await launch(undefined, 3);
    const clips = await launchVideo(undefined, 2);
    const notReady = await launch(undefined, 2); // ещё не готовы — не считаются
    const [strangers] = await launch(stranger, 1);
    const ready = [...images, ...clips, strangers!];
    const files = { originalKey: "o", previewKey: "p", thumbKey: "t" };
    const clipFiles = { ...files, clipKey: "c", lastFrameKey: "f", durationMs: 5000, hasAudio: false };
    await db.update(results).set({ ...clipFiles }).where(inArray(results.id, clips));
    await db.update(results).set({ status: "ready", ...files }).where(inArray(results.id, ready));
    await db.update(results).set({ status: "failed" }).where(eq(results.id, images[2]!));
    await favorite(images[0]!, "2026-10-30T10:00:00Z");
    await favorite(clips[0]!, "2026-10-30T11:00:00Z");

    const response = await request("/counts", me);
    expect(response.status).toBe(200);
    expect(feedCountsSchema.parse(await response.json())).toEqual({ all: 4, images: 2, videos: 2, favorites: 2 });
  });

  it("без входа — 401", async () => {
    const { db } = await setup();
    const { app } = createTestApp(db);
    expect((await app.request("/api/feed/counts")).status).toBe(401);
  });
});
