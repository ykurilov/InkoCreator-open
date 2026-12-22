import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generations, results } from "@server/db/schema";
import { deleteFiles, jpegCopyKey, saveFile, saveResultImage, storeVideo } from "@server/files";
import { feedItemSchema, resultNeighborsSchema } from "@shared/api/feed";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Действия с одним результатом (S6): карточка, избранное, скачивание оригинала, соседи в той же вкладке.

const testDb = useTestDatabase();

/** Строки журнала ошибок (без ERROR_LOG_DIR он пишет в stderr). */
function captureLog() {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return typeof rest.at(-1) === "function" ? original("", rest.at(-1) as () => void) : true;
  }) as typeof process.stderr.write);
  return { text: () => lines.join("") };
}
afterEach(() => vi.restoreAllMocks());

const tinyVideoUri = () =>
  `data:video/mp4;base64,${readFileSync(new URL("../fixtures/video/tiny.mp4", import.meta.url)).toString("base64")}`;

async function setup() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const me = await loginAs(db, { balance: 100_000 });
  const stranger = await loginAs(db, { balance: 100_000 });

  /** Генерация из одного варианта, сразу готовая: файлы на диске, статус ready. */
  const readyResult = async (session = me, data?: Buffer) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    expect(response.status).toBe(201);
    const id: string = (await response.json()).results[0].id;
    const png = data ?? (await sharp({ create: { width: 64, height: 48, channels: 3, background: "#c84" } }).png().toBuffer());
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
  /** Готовое видео: настоящий mp4 (образец из tests/fixtures/video) со всеми файлами обработки. */
  const readyVideo = async (session = me) => {
    const response = await app.request("/api/generations", jsonRequest(session.headers, videoLaunchBody()));
    expect(response.status).toBe(201);
    const id: string = (await response.json()).results[0].id;
    const stored = await storeVideo(deps.config, { userId: session.user.id, resultId: id, source: tinyVideoUri() });
    await db
      .update(results)
      .set({ status: "ready", ...stored })
      .where(eq(results.id, id));
    return { id, bytes: readFileSync(new URL("../fixtures/video/tiny.mp4", import.meta.url)) };
  };
  const request = (path: string, method = "GET", session = me, headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { ...session.headers, ...headers } });
  return { db, app, deps, me, stranger, readyResult, readyVideo, request };
}

describe("GET /api/results/:id", () => {
  it("карточка своего результата", async () => {
    const { readyResult, request } = await setup();
    const id = await readyResult();
    const response = await request(`/api/results/${id}`);
    expect(response.status).toBe(200);
    const item = feedItemSchema.parse(await response.json());
    expect(item).toMatchObject({ id, status: "ready", isFavorite: false });
    expect(item.previewUrl).toMatch(/^\/files\//);
  });
});

describe("избранное", () => {
  it("PUT ставит is_favorite и favorited_at, DELETE снимает; оба шлют событие result", async () => {
    const { db, deps, me, readyResult, request } = await setup();
    const id = await readyResult();
    const events: unknown[] = [];
    deps.bus.subscribe(me.user.id, (event) => events.push(event));

    const put = await request(`/api/results/${id}/favorite`, "PUT");
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ isFavorite: true });
    let [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.isFavorite).toBe(true);
    expect(row!.favoritedAt).toBeInstanceOf(Date);

    // Повторное нажатие не сдвигает время добавления.
    const firstFavoritedAt = row!.favoritedAt!.getTime();
    await request(`/api/results/${id}/favorite`, "PUT");
    [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.favoritedAt!.getTime()).toBe(firstFavoritedAt);

    const del = await request(`/api/results/${id}/favorite`, "DELETE");
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ isFavorite: false });
    [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.isFavorite).toBe(false);
    expect(row!.favoritedAt).toBeNull();

    expect(events).toContainEqual({ type: "result", data: expect.objectContaining({ id, isFavorite: true }) });
    expect(events.at(-1)).toEqual({ type: "result", data: expect.objectContaining({ id, isFavorite: false }) });
  });

  it("в избранное — только готовая работа: «в работе» — 422 и без пометки, снять пометку можно всегда", async () => {
    const { db, app, me, request } = await setup();
    const launched = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })));
    const id: string = (await launched.json()).results[0].id;

    expect((await request(`/api/results/${id}/favorite`, "PUT")).status).toBe(422);
    const [row] = await db.select().from(results).where(eq(results.id, id));
    expect(row!.isFavorite).toBe(false);
    expect((await request(`/api/results/${id}/favorite`, "DELETE")).status).toBe(200);
  });
});

describe("GET /api/results/:id/download", () => {
  it("отдаёт оригинал в его формате вложением с именем inkocreator-<дата>-<id>.png", async () => {
    const { db, readyResult, request } = await setup();
    const id = await readyResult();
    const response = await request(`/api/results/${id}/download`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    const [row] = await db.select().from(results).where(eq(results.id, id));
    const date = row!.createdAt.toISOString().slice(0, 10);
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="inkocreator-${date}-${id}.png"`);
    const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    expect(meta).toMatchObject({ format: "png", width: 64, height: 48 });
  });

  it("видео: video/mp4, имя inkocreator-<дата>-<id>.mp4, файл целиком", async () => {
    const { db, readyVideo, request } = await setup();
    const { id } = await readyVideo();
    const response = await request(`/api/results/${id}/download`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    const [row] = await db.select().from(results).where(eq(results.id, id));
    const date = row!.createdAt.toISOString().slice(0, 10);
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="inkocreator-${date}-${id}.mp4"`);
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBe(row!.bytes);
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(body.subarray(4, 8).toString("latin1")).toBe("ftyp");
  });

  it("видео: Range отдаёт кусок (206), конец за файлом — 416, без Range — Accept-Ranges", async () => {
    const { readyVideo, request, me } = await setup();
    const { id } = await readyVideo();
    const whole = Buffer.from(await (await request(`/api/results/${id}/download`)).arrayBuffer());

    const head = await request(`/api/results/${id}/download`, "GET", me, { Range: "bytes=0-99" });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe(`bytes 0-99/${whole.length}`);
    expect(head.headers.get("content-length")).toBe("100");
    expect(Buffer.from(await head.arrayBuffer()).equals(whole.subarray(0, 100))).toBe(true);

    const tail = await request(`/api/results/${id}/download`, "GET", me, { Range: "bytes=-50" });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer()).equals(whole.subarray(whole.length - 50))).toBe(true);

    const beyond = await request(`/api/results/${id}/download`, "GET", me, { Range: `bytes=${whole.length}-` });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe(`bytes */${whole.length}`);

    expect((await request(`/api/results/${id}/download`)).headers.get("accept-ranges")).toBe("bytes");
  });

  // «Сохранить в Фото» на iPhone: PNG, JPEG, GIF и MP4 «Фото» берут как есть, WEBP и SVG — переводим в PNG.
  it("?for=photos: PNG и видео — как есть, тем же типом и именем", async () => {
    const { readyResult, readyVideo, request } = await setup();
    const id = await readyResult();
    const png = await request(`/api/results/${id}/download?for=photos`);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-disposition")).toMatch(new RegExp(`filename="inkocreator-\\d{4}-\\d{2}-\\d{2}-${id}\\.png"$`));
    const { id: videoId } = await readyVideo();
    const video = await request(`/api/results/${videoId}/download?for=photos`);
    expect(video.headers.get("content-type")).toBe("video/mp4");
    expect(video.headers.get("content-disposition")).toMatch(/\.mp4"$/);
  });

  it("?for=photos: WEBP без фона — PNG с прозрачностью; без параметра — оригинал WEBP", async () => {
    const { me, readyResult, request } = await setup();
    // Слева прозрачная половина, справа — красная.
    const raw = Buffer.alloc(8 * 4 * 4);
    for (let pixel = 0; pixel < 32; pixel++) if (pixel % 8 >= 4) raw.set([255, 0, 0, 255], pixel * 4);
    const webp = await sharp(raw, { raw: { width: 8, height: 4, channels: 4 } }).webp({ lossless: true }).toBuffer();
    const id = await readyResult(me, webp);

    expect((await request(`/api/results/${id}/download`)).headers.get("content-type")).toBe("image/webp");
    const response = await request(`/api/results/${id}/download?for=photos`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toMatch(new RegExp(`-${id}\\.png"$`));
    const body = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get("content-length")).toBe(String(body.length));
    const { data, info } = await sharp(body).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ format: "raw", width: 8, height: 4, channels: 4 });
    expect(data[3]).toBe(0);
    expect([...data.subarray(7 * 4, 8 * 4)]).toEqual([255, 0, 0, 255]);
  });

  it("?for=photos: SVG — PNG не меньше 2048 px по длинной стороне", async () => {
    const { me, readyResult, request } = await setup();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect x="100" width="100" height="100" fill="#0a0"/></svg>');
    const id = await readyResult(me, svg);
    const response = await request(`/api/results/${id}/download?for=photos`);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toMatch(/\.png"$/);
    const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    expect(meta).toMatchObject({ format: "png", width: 2048, height: 1024, hasAlpha: true });
  });

  // Лёгкая копия PNG: JPEG в разы меньше, при хорошем качестве на глаз. Прозрачный фон в JPEG — белый.
  const opaquePng = (width = 640, height = 480) =>
    sharp({ create: { width, height, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).png().toBuffer();

  it("?format=jpeg: PNG — JPEG того же размера вложением .jpg, заметно легче оригинала", async () => {
    const { db, me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng());
    const original = Buffer.from(await (await request(`/api/results/${id}/download`)).arrayBuffer());
    const response = await request(`/api/results/${id}/download?format=jpeg`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    const [row] = await db.select().from(results).where(eq(results.id, id));
    const date = row!.createdAt.toISOString().slice(0, 10);
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="inkocreator-${date}-${id}.jpg"`);
    const body = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(await sharp(body).metadata()).toMatchObject({ format: "jpeg", width: 640, height: 480 });
    expect(body.length).toBeLessThan(original.length / 2);
  });

  it("?format=jpeg: прозрачный фон PNG становится белым, цвет остаётся", async () => {
    const { me, readyResult, request } = await setup();
    // Слева прозрачная половина, справа — красная.
    const raw = Buffer.alloc(16 * 8 * 4);
    for (let pixel = 0; pixel < 128; pixel++) if (pixel % 16 >= 8) raw.set([255, 0, 0, 255], pixel * 4);
    const id = await readyResult(me, await sharp(raw, { raw: { width: 16, height: 8, channels: 4 } }).png().toBuffer());
    const response = await request(`/api/results/${id}/download?format=jpeg`);
    const { data, info } = await sharp(Buffer.from(await response.arrayBuffer())).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(3);
    const at = (x: number, y: number) => [...data.subarray((y * 16 + x) * 3, (y * 16 + x) * 3 + 3)];
    for (const channel of at(1, 4)) expect(channel).toBeGreaterThan(245);
    const [red, green, blue] = at(14, 4);
    expect(red).toBeGreaterThan(220);
    expect(green).toBeLessThan(40);
    expect(blue).toBeLessThan(40);
  });

  it("?format=jpeg: повтор отдаётся из готовой копии — оригинал уже не читается; докачка по Range работает", async () => {
    const { deps, db, me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng());
    const first = Buffer.from(await (await request(`/api/results/${id}/download?format=jpeg`)).arrayBuffer());
    const [row] = await db.select().from(results).where(eq(results.id, id));
    await deleteFiles(deps.config, [row!.originalKey!]);
    const again = await request(`/api/results/${id}/download?format=jpeg`);
    expect(again.status).toBe(200);
    expect(Buffer.from(await again.arrayBuffer()).equals(first)).toBe(true);
    const head = await request(`/api/results/${id}/download?format=jpeg`, "GET", me, { Range: "bytes=0-9" });
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe(`bytes 0-9/${first.length}`);
  });

  it("?format=jpeg: одновременные первые запросы делают одну копию, все получают один и тот же файл", async () => {
    const { me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng());
    const bodies = await Promise.all(
      [1, 2, 3].map(async () => Buffer.from(await (await request(`/api/results/${id}/download?format=jpeg`)).arrayBuffer())),
    );
    expect(bodies[1]!.equals(bodies[0]!)).toBe(true);
    expect(bodies[2]!.equals(bodies[0]!)).toBe(true);
  });

  it("?format=jpeg вместе с ?for=photos — JPEG: «Фото» его берут", async () => {
    const { me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng());
    const response = await request(`/api/results/${id}/download?for=photos&format=jpeg`);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("content-disposition")).toMatch(/\.jpg"$/);
  });

  it("?format=jpeg у JPEG, WEBP, SVG, GIF и видео — оригинал как есть: выбор формата только у PNG", async () => {
    const { me, readyResult, readyVideo, request } = await setup();
    const sources: [Buffer, string][] = [
      [await sharp({ create: { width: 32, height: 32, channels: 3, background: "#48c" } }).jpeg().toBuffer(), "image/jpeg"],
      [await sharp({ create: { width: 32, height: 32, channels: 3, background: "#48c" } }).webp().toBuffer(), "image/webp"],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="10" height="10" fill="#0a0"/></svg>'), "image/svg+xml"],
      [await sharp({ create: { width: 32, height: 32, channels: 3, background: "#48c" } }).gif().toBuffer(), "image/gif"],
    ];
    for (const [data, mime] of sources) {
      const id = await readyResult(me, data);
      expect((await request(`/api/results/${id}/download?format=jpeg`)).headers.get("content-type"), mime).toBe(mime);
    }
    const { id: videoId } = await readyVideo();
    expect((await request(`/api/results/${videoId}/download?format=jpeg`)).headers.get("content-type")).toBe("video/mp4");
  });

  it("?format=jpeg больше самой большой картинки студии — оригинал PNG, а не ошибка", async () => {
    const { db, me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng(64, 48));
    // Размер работы — из строки: так сервер решает, не открывая файл.
    await db.update(results).set({ width: 10_000, height: 7_001 }).where(eq(results.id, id));
    const response = await request(`/api/results/${id}/download?format=jpeg`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toMatch(/\.png"$/);
  });

  it("?format=jpeg: сжать не вышло — оригинал и запись в журнал, а не 500", async () => {
    const { db, deps, me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng(64, 48));
    const [row] = await db.select().from(results).where(eq(results.id, id));
    await saveFile(deps.config, row!.originalKey!, Buffer.from("не картинка"), "image/png");
    const log = captureLog();
    const response = await request(`/api/results/${id}/download?format=jpeg`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(log.text()).toContain("files.jpeg_copy_failed");
  });

  it("?format=jpeg: хранилище не пишет копию — человек получает JPEG, сбой в журнале один раз, а не на каждый повтор", async () => {
    const { db, deps, me, readyResult, request } = await setup();
    const id = await readyResult(me, await opaquePng(64, 48));
    const [row] = await db.select().from(results).where(eq(results.id, id));
    // Папка на месте файла копии: запись в неё не проходит.
    await mkdir(path.join(deps.config.files.dir, jpegCopyKey(row!.originalKey!)), { recursive: true });
    const log = captureLog();
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await request(`/api/results/${id}/download?format=jpeg`);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      await response.arrayBuffer();
    }
    expect(log.text().split("files.jpeg_copy_store_failed").length - 1).toBe(1);
  });

  it("неизвестный формат → 422", async () => {
    const { readyResult, request } = await setup();
    const id = await readyResult();
    expect((await request(`/api/results/${id}/download?format=tiff`)).status).toBe(422);
  });

  it("карточка картинки знает формат оригинала: по нему студия предлагает лёгкий JPEG", async () => {
    const { me, readyResult, request } = await setup();
    const png = await readyResult();
    const webp = await readyResult(me, await sharp({ create: { width: 8, height: 8, channels: 3, background: "#48c" } }).webp().toBuffer());
    const item = async (id: string) => feedItemSchema.parse(await (await request(`/api/results/${id}`)).json());
    expect(await item(png)).toMatchObject({ kind: "image", originalFormat: "png" });
    expect(await item(webp)).toMatchObject({ kind: "image", originalFormat: "webp" });
  });

  it("результат без файла (ещё в работе) → 404", async () => {
    const { app, me, request } = await setup();
    const launched = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })));
    const id = (await launched.json()).results[0].id;
    expect((await request(`/api/results/${id}/download`)).status).toBe(404);
  });
});

describe("GET /api/results/:id/neighbors", () => {
  it("соседи в той же вкладке: prev — новее, next — старше; только готовые", async () => {
    const { db, app, me, readyResult, request } = await setup();
    const oldest = await readyResult();
    const middle = await readyResult();
    // Карточка «в работе» между ними: листание её пропускает.
    await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })));
    const newest = await readyResult();

    const neighbors = async (id: string, tab: string) => {
      const response = await request(`/api/results/${id}/neighbors?tab=${tab}`);
      expect(response.status).toBe(200);
      const json = resultNeighborsSchema.parse(await response.json());
      return [json.prev?.id ?? null, json.next?.id ?? null];
    };

    expect(await neighbors(middle, "all")).toEqual([newest, oldest]);
    expect(await neighbors(newest, "all")).toEqual([null, middle]);
    expect(await neighbors(oldest, "images")).toEqual([middle, null]);

    // «Избранное» — по времени добавления, а не по времени создания.
    await request(`/api/results/${newest}/favorite`, "PUT");
    await request(`/api/results/${oldest}/favorite`, "PUT");
    await db.update(results).set({ favoritedAt: new Date(Date.now() + 1000) }).where(eq(results.id, oldest));
    expect(await neighbors(oldest, "favorites")).toEqual([null, newest]);
    expect(await neighbors(newest, "favorites")).toEqual([oldest, null]);
  });

  it("картинки и видео листаются вперемешку в «Все» и «Избранное», во «Видео» — только видео", async () => {
    const { readyResult, readyVideo, request } = await setup();
    const image = await readyResult();
    const { id: videoA } = await readyVideo();
    const { id: videoB } = await readyVideo();
    const imageNewest = await readyResult();

    const neighbors = async (id: string, tab: string) => {
      const json = resultNeighborsSchema.parse(await (await request(`/api/results/${id}/neighbors?tab=${tab}`)).json());
      return { prev: json.prev?.id ?? null, next: json.next?.id ?? null, kinds: [json.prev?.kind, json.next?.kind] };
    };

    expect(await neighbors(videoB, "all")).toMatchObject({ prev: imageNewest, next: videoA, kinds: ["image", "video"] });
    expect(await neighbors(videoA, "all")).toMatchObject({ prev: videoB, next: image, kinds: ["video", "image"] });

    expect(await neighbors(videoA, "videos")).toMatchObject({ prev: videoB, next: null });
    expect(await neighbors(videoB, "videos")).toMatchObject({ prev: null, next: videoA });

    await request(`/api/results/${image}/favorite`, "PUT");
    await request(`/api/results/${videoA}/favorite`, "PUT");
    await request(`/api/results/${imageNewest}/favorite`, "PUT");
    // «Избранное» — по времени добавления: новее всех imageNewest, старше всех image.
    expect(await neighbors(videoA, "favorites")).toMatchObject({ prev: imageNewest, next: image, kinds: ["image", "image"] });
  });

  it("неверная вкладка → 422", async () => {
    const { readyResult, request } = await setup();
    const id = await readyResult();
    expect((await request(`/api/results/${id}/neighbors?tab=video`)).status).toBe(422);
  });
});

describe("чужой результат", () => {
  it("404 на каждом адресе, избранное не меняется", async () => {
    const { db, stranger, readyResult, request } = await setup();
    const theirs = await readyResult(stranger);
    const calls: [string, string][] = [
      [`/api/results/${theirs}`, "GET"],
      [`/api/results/${theirs}/favorite`, "PUT"],
      [`/api/results/${theirs}/favorite`, "DELETE"],
      [`/api/results/${theirs}/download`, "GET"],
      [`/api/results/${theirs}/neighbors?tab=all`, "GET"],
      ["/api/results/not-a-uuid/download", "GET"],
    ];
    for (const [path, method] of calls) expect((await request(path, method)).status, `${method} ${path}`).toBe(404);
    const [row] = await db.select().from(results).where(eq(results.id, theirs));
    expect(row!.isFavorite).toBe(false);
  });
});
