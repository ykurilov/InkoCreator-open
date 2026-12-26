import { readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { withTransaction } from "@server/db/client";
import { newId } from "@server/db/ids";
import { generations, references, results } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { createDeletedResultsPurge, expireOldVideos, PURGE_FIRST_DELAY_MS, PURGE_INTERVAL_MS } from "@server/feed/purge";
import { deleteFiles, fileKey, processImage, readFile, saveFile, saveResultImage } from "@server/files";
import { feedItemSchema, feedPageSchema, VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";
import { referenceSchema } from "@shared/api/references";
import { shareStatusSchema } from "@shared/api/shares";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Ограничение срока хранения готовых видеофайлов (по умолчанию 14 дней):
// удаляется только тяжёлый видеофайл и клип, а карточка, превью-кадр, последний кадр, промпт и параметры остаются.

const testDb = useTestDatabase();
const DAY = 86_400_000;
const BASE = "https://inkocreator.test";
const TINY_VIDEO = readFileSync("tests/fixtures/video/tiny.mp4");

const png = (width = 640, height = 360, color = "#2a60d0") =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

async function setup(videoRetentionDays = 14) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date("2026-12-21T12:00:00.000Z"));
  const config = testConfig({ databaseUrl: testDb.current.url, publicBaseUrl: BASE, videoRetentionDays });
  const { app, deps } = createTestApp(db, { clock, config });
  const me = await loginAs(db, { balance: 100_000 });

  // Убираем просроченные видео прошлых тестов в общей БД, чтобы счёт был точным.
  await expireOldVideos({ ...deps, config: { ...config, videoRetentionDays: 1 } });

  async function readyVideo(options: { readyDaysAgo: number; readyAtNull?: boolean; prompt?: string; color?: string } = { readyDaysAgo: 0 }) {
    const resultId = newId();
    const generationId = newId();
    const frame = await processImage(await png(640, 360, options.color ?? "#2a60d0"));
    const keys = {
      originalKey: fileKey(me.user.id, "video", resultId, "mp4"),
      previewKey: fileKey(me.user.id, "preview", resultId, "webp"),
      thumbKey: fileKey(me.user.id, "thumb", resultId, "webp"),
      clipKey: fileKey(me.user.id, "clip", resultId, "mp4"),
      lastFrameKey: fileKey(me.user.id, "frame", resultId, "png"),
    };
    await saveFile(deps.config, keys.originalKey, TINY_VIDEO, "video/mp4");
    await saveFile(deps.config, keys.previewKey, frame.preview, "image/webp");
    await saveFile(deps.config, keys.thumbKey, frame.thumb, "image/webp");
    await saveFile(deps.config, keys.clipKey, TINY_VIDEO, "video/mp4");
    await saveFile(deps.config, keys.lastFrameKey, frame.original, "image/png");

    const at = new Date(clock.ms() - options.readyDaysAgo * DAY);
    await db.insert(generations).values({
      id: generationId,
      providerTaskId: crypto.randomUUID(),
      userId: me.user.id,
      clientId: crypto.randomUUID(),
      prompt: options.prompt ?? "волна на закате",
      modelId: "minimax-h3-fast",
      kind: "video",
      params: { kind: "video", resolution: "480p", aspect: "16:9", duration: 5, sound: "on", mode: "text" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "test",
      status: "completed",
      deadlineAt: at,
      createdAt: at,
    });
    const [row] = await db
      .insert(results)
      .values({
        id: resultId,
        generationId,
        userId: me.user.id,
        variantIndex: 0,
        kind: "video",
        status: "ready",
        width: 640,
        height: 360,
        ...keys,
        durationMs: 5000,
        hasAudio: true,
        mime: "video/mp4",
        createdAt: at,
        readyAt: options.readyAtNull ? null : at,
      })
      .returning();
    return row!;
  }

  async function readyImage(daysAgo: number) {
    const resultId = newId();
    const generationId = newId();
    const saved = await saveResultImage(deps.config, { userId: me.user.id, resultId, data: await png(320, 240, "#d0602a") });
    const at = new Date(clock.ms() - daysAgo * DAY);
    await db.insert(generations).values({
      id: generationId,
      providerTaskId: crypto.randomUUID(),
      userId: me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "рыжий кот",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "test",
      status: "completed",
      deadlineAt: at,
      createdAt: at,
    });
    const [row] = await db
      .insert(results)
      .values({
        id: resultId,
        generationId,
        userId: me.user.id,
        variantIndex: 0,
        kind: "image",
        status: "ready",
        ...saved,
        createdAt: at,
        readyAt: at,
      })
      .returning();
    return row!;
  }

  const exists = async (key: string) => (await readFile(deps.config, key)) !== null;
  const resultRow = async (id: string) => (await db.select().from(results).where(eq(results.id, id)))[0];

  return { db, app, deps, clock, config, me, readyVideo, readyImage, exists, resultRow };
}

describe("ограничение срока хранения видеофайлов", () => {
  it("GET /api/bootstrap отдаёт videoRetentionDays (14 по умолчанию и 0 при отключении)", async () => {
    const t = await setup(14);
    const boot14 = await (await t.app.request("/api/bootstrap", { headers: t.me.headers })).json();
    expect(boot14.videoRetentionDays).toBe(14);

    const zero = await setup(0);
    const boot0 = await (await zero.app.request("/api/bootstrap", { headers: zero.me.headers })).json();
    expect(boot0.videoRetentionDays).toBe(0);
  });

  it("видео младше 14 дней не трогается и отдаёт videoExpiresAt; картинки старше 14 дней тоже не трогаются", async () => {
    const t = await setup(14);
    const fresh = await t.readyVideo({ readyDaysAgo: 10, prompt: "свежее видео" });
    const oldImage = await t.readyImage(30);

    expect(await expireOldVideos(t.deps)).toBe(0);

    const freshRow = await t.resultRow(fresh.id);
    expect(freshRow!.fileExpiredAt).toBeNull();
    expect(freshRow!.originalKey).toBe(fresh.originalKey);
    expect(await t.exists(fresh.originalKey!)).toBe(true);
    expect(await t.exists(fresh.clipKey!)).toBe(true);

    const imgRow = await t.resultRow(oldImage.id);
    expect(imgRow!.fileExpiredAt).toBeNull();
    expect(await t.exists(oldImage.originalKey!)).toBe(true);

    const itemRes = await t.app.request(`/api/results/${fresh.id}`, { headers: t.me.headers });
    expect(itemRes.status).toBe(200);
    const item = feedItemSchema.parse(await itemRes.json());
    expect(item.kind).toBe("video");
    if (item.kind === "video") {
      expect(item.fileExpired).toBe(false);
      expect(item.videoUrl).toMatch(/^\/files\//);
      expect(item.clipUrl).toMatch(/^\/files\//);
      expect(item.videoExpiresAt).toBe(new Date(fresh.readyAt!.getTime() + 14 * DAY).toISOString());
    }
  });

  it("видео старше 14 дней: удаляются только видеофайлы, карточка и превью остаются, API/скачивание/референс не дают 500", async () => {
    const t = await setup(14);
    const old = await t.readyVideo({ readyDaysAgo: 15, prompt: "закат над морем" });
    const oldNoReadyAt = await t.readyVideo({ readyDaysAgo: 15, readyAtNull: true, prompt: "без readyAt" });

    expect(await expireOldVideos(t.deps)).toBe(2);
    // Повторный проход идемпотентен.
    expect(await expireOldVideos(t.deps)).toBe(0);

    for (const v of [old, oldNoReadyAt]) {
      const row = await t.resultRow(v.id);
      expect(row).toBeDefined();
      expect(row!.fileExpiredAt).toBeInstanceOf(Date);
      expect(row!.originalKey).toBeNull();
      expect(row!.clipKey).toBeNull();
      expect(row!.previewKey).toBe(v.previewKey);
      expect(row!.thumbKey).toBe(v.thumbKey);
      expect(row!.lastFrameKey).toBe(v.lastFrameKey);

      // Тяжёлый видеофайл и клип удалены с диска; постер, миниатюра и последний кадр целы.
      expect(await t.exists(v.originalKey!)).toBe(false);
      expect(await t.exists(v.clipKey!)).toBe(false);
      expect(await t.exists(v.previewKey!)).toBe(true);
      expect(await t.exists(v.thumbKey!)).toBe(true);
      expect(await t.exists(v.lastFrameKey!)).toBe(true);
    }

    // Лента отдаёт карточку с fileExpired: true, превью и промптом, без videoUrl/clipUrl.
    const feedRes = await t.app.request("/api/feed", { headers: t.me.headers });
    expect(feedRes.status).toBe(200);
    const page = feedPageSchema.parse(await feedRes.json());
    const card = page.items.find((i) => i.id === old.id);
    expect(card).toBeDefined();
    expect(card!.kind).toBe("video");
    if (card!.kind === "video") {
      expect(card!.fileExpired).toBe(true);
      expect(card!.videoExpiresAt).toBeNull();
      expect(card!.videoUrl).toBeNull();
      expect(card!.clipUrl).toBeNull();
      expect(card!.previewUrl).toMatch(/^\/files\//);
      expect(card!.thumbUrl).toMatch(/^\/files\//);
      expect(card!.prompt).toBe("закат над морем");
      expect(card!.lastFrameReady).toBe(true);
    }

    // Скачивание: 410 с понятным русским текстом (без 500).
    const dl = await t.app.request(`/api/results/${old.id}/download`, { headers: t.me.headers });
    expect(dl.status).toBe(410);
    expect(await dl.json()).toMatchObject({ error: "video_expired", message: VIDEO_EXPIRED_MESSAGE });

    // Референс из видеорезультата (без frame): 410 с понятным русским текстом (без 500).
    const refVideo = await t.app.request("/api/references/from-result", jsonRequest(t.me.headers, { resultId: old.id }));
    expect(refVideo.status).toBe(410);
    expect(await refVideo.json()).toMatchObject({ error: "video_expired", message: VIDEO_EXPIRED_MESSAGE });

    // Последний кадр видео (frame: "last") остался — его всё ещё можно взять!
    const refFrame = await t.app.request("/api/references/from-result", jsonRequest(t.me.headers, { resultId: old.id, frame: "last" }));
    expect(refFrame.status).toBe(201);
    expect(referenceSchema.parse(await refFrame.json()).source).toBe("video_frame");
  });

  it("публичная ссылка /w/:token для просроченного видео показывает постер и пометку, а /file отвечает 410", async () => {
    const t = await setup(14);
    const video = await t.readyVideo({ readyDaysAgo: 15, prompt: "тайный промпт" });
    // Публикуем до истечения файла.
    const pub = await t.app.request(`/api/results/${video.id}/share`, { method: "POST", headers: t.me.headers });
    expect(pub.status).toBe(200);
    const { url } = shareStatusSchema.parse(await pub.json());
    const path = new URL(url!).pathname;

    expect(await expireOldVideos(t.deps)).toBe(1);

    // Страница /w/:token продолжает отдавать 200 с постером и пометкой, без тега <video> и og:video.
    const page = await t.app.request(path);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(VIDEO_EXPIRED_MESSAGE);
    expect(html).toContain('data-testid="share-video-expired"');
    expect(html).toContain(`src="${path}/preview"`);
    expect(html).not.toContain("<video");
    expect(html).not.toContain("og:video");
    expect(html).toContain(`og:image`);

    // Превью и og.jpg работают.
    expect((await t.app.request(`${path}/preview`)).status).toBe(200);
    expect((await t.app.request(`${path}/og.jpg`)).status).toBe(200);

    // Прямой запрос видеофайла — аккуратный 410 без 500.
    const fileRes = await t.app.request(`${path}/file`);
    expect(fileRes.status).toBe(410);
    expect(await fileRes.json()).toMatchObject({ error: "video_expired", message: VIDEO_EXPIRED_MESSAGE });

    // Неопубликованное просроченное видео нельзя заново опубликовать.
    const another = await t.readyVideo({ readyDaysAgo: 15 });
    expect(await expireOldVideos(t.deps)).toBe(1);
    const statusRes = await t.app.request(`/api/results/${another.id}/share`, { headers: t.me.headers });
    expect(statusRes.status).toBe(200);
    expect(shareStatusSchema.parse(await statusRes.json())).toEqual({ publishable: false, reason: VIDEO_EXPIRED_MESSAGE, url: null });
    const refuseRes = await t.app.request(`/api/results/${another.id}/share`, { method: "POST", headers: t.me.headers });
    expect(refuseRes.status).toBe(422);
  });

  it("VIDEO_RETENTION_DAYS=0 отключает очистку и скрывает videoExpiresAt", async () => {
    const t = await setup(0);
    const old = await t.readyVideo({ readyDaysAgo: 60 });

    expect(await expireOldVideos(t.deps)).toBe(0);
    expect((await t.resultRow(old.id))!.fileExpiredAt).toBeNull();
    expect(await t.exists(old.originalKey!)).toBe(true);

    const item = feedItemSchema.parse(await (await t.app.request(`/api/results/${old.id}`, { headers: t.me.headers })).json());
    expect(item.kind === "video" && item.videoExpiresAt).toBeNull();
    expect(item.kind === "video" && item.fileExpired).toBe(false);
  });

  it("не удаляет файл с диска, если на тот же ключ ссылается другая запись", async () => {
    const t = await setup(14);
    const old = await t.readyVideo({ readyDaysAgo: 20 });
    // Имитируем, что другая запись (референс) ссылается на тот же ключ.
    await t.db.insert(references).values({
      id: newId(),
      userId: t.me.user.id,
      source: "upload",
      kind: "video",
      fileKey: old.originalKey!,
      width: 640,
      height: 360,
      bytes: TINY_VIDEO.length,
      mime: "video/mp4",
      durationMs: 5000,
    });

    expect(await expireOldVideos(t.deps)).toBe(1);
    expect((await t.resultRow(old.id))!.fileExpiredAt).toBeInstanceOf(Date);
    expect((await t.resultRow(old.id))!.originalKey).toBeNull();
    // originalKey не удалён с диска, т.к. на него ссылается references; clipKey удалён.
    expect(await t.exists(old.originalKey!)).toBe(true);
    expect(await t.exists(old.clipKey!)).toBe(false);
  });

  it("две копии сервера (blue/green) запускают очистку одновременно: каждое видео очищается ровно один раз", async () => {
    const t = await setup(14);
    const videos = [];
    for (let i = 0; i < 4; i++) videos.push(await t.readyVideo({ readyDaysAgo: 20 }));
    const other = createTestApp(t.db, { clock: t.clock, config: t.config }).deps;

    const counts = await Promise.all([expireOldVideos(t.deps), expireOldVideos(other)]);
    expect(counts[0]! + counts[1]!).toBe(4);
    for (const v of videos) {
      expect((await t.resultRow(v.id))!.fileExpiredAt).toBeInstanceOf(Date);
      expect(await t.exists(v.originalKey!)).toBe(false);
    }
  });

  it("расписание очистки в createDeletedResultsPurge запускает и очистку старых видео", async () => {
    const t = await setup(14);
    const timers = createManualTimers(t.clock);
    const purge = createDeletedResultsPurge({ ...t.deps, timers });
    const old = await t.readyVideo({ readyDaysAgo: 15 });

    purge.start();
    expect(timers.pending().map((p) => p.ms)).toEqual([PURGE_FIRST_DELAY_MS]);
    timers.fireNext();
    await purge.idle();
    expect((await t.resultRow(old.id))!.fileExpiredAt).toBeInstanceOf(Date);
    expect(await t.exists(old.originalKey!)).toBe(false);
    expect(timers.pending().map((p) => p.ms)).toEqual([PURGE_INTERVAL_MS]);

    await purge.stop();
    expect(timers.pending()).toEqual([]);
  });

  it("expireOldVideos публикует обновлённую карточку (result) в шину событий владельца, но не для удалённой работы", async () => {
    const t = await setup(14);
    const live = await t.readyVideo({ readyDaysAgo: 15, prompt: "живое видео" });
    const deleted = await t.readyVideo({ readyDaysAgo: 15, prompt: "удалённое видео" });
    await t.db.update(results).set({ deletedAt: t.clock.now() }).where(eq(results.id, deleted.id));

    const events: AppEvent[] = [];
    const unsubscribe = t.deps.bus.subscribe(t.me.user.id, (event) => events.push(event));
    try {
      expect(await expireOldVideos(t.deps)).toBe(2);
    } finally {
      unsubscribe();
    }

    const resultEvents = events.filter((e): e is Extract<AppEvent, { type: "result" }> => e.type === "result");
    expect(resultEvents.map((e) => e.data.id)).toEqual([live.id]);
    const item = resultEvents[0]!.data;
    expect(item.kind).toBe("video");
    if (item.kind === "video") {
      expect(item.fileExpired).toBe(true);
      expect(item.videoUrl).toBeNull();
      expect(item.clipUrl).toBeNull();
      expect(item.videoExpiresAt).toBeNull();
    }
  });

  it("при сбое удаления файла (даже после перезапуска сервера) ключи не теряются, а следующий проход на новом процессе дочищает оба файла и фиксирует истечение", async () => {
    const t = await setup(14);
    const old = await t.readyVideo({ readyDaysAgo: 15, prompt: "сбой диска" });
    const events: AppEvent[] = [];

    const clipDir = path.dirname(path.join(t.config.files.dir, old.clipKey!));
    try {
      // Запрещаем запись в каталог клипа: удаление падает с EACCES.
      await chmod(clipDir, 0o555);
      expect(await expireOldVideos(t.deps)).toBe(0);

      // БД ещё не обнулила ключи (нет потери отслеживания при рестарте), клип на месте.
      const stillPending = await t.resultRow(old.id);
      expect(stillPending!.fileExpiredAt).toBeNull();
      expect(stillPending!.originalKey).toBe(old.originalKey);
      expect(stillPending!.clipKey).toBe(old.clipKey);
      expect(await t.exists(old.clipKey!)).toBe(true);
    } finally {
      await chmod(clipDir, 0o755);
    }

    // Имитируем перезапуск сервера (свежий config и deps без памяти прошлого процесса).
    const restartedConfig = testConfig({ databaseUrl: testDb.current.url, publicBaseUrl: BASE, videoRetentionDays: 14 });
    const restarted = createTestApp(t.db, { clock: t.clock, config: restartedConfig });
    const unsubscribe = restarted.deps.bus.subscribe(t.me.user.id, (event) => events.push(event));
    try {
      expect(await expireOldVideos(restarted.deps)).toBe(1);
    } finally {
      unsubscribe();
    }

    const expired = await t.resultRow(old.id);
    expect(expired!.fileExpiredAt).toBeInstanceOf(Date);
    expect(expired!.originalKey).toBeNull();
    expect(expired!.clipKey).toBeNull();
    expect(await t.exists(old.originalKey!)).toBe(false);
    expect(await t.exists(old.clipKey!)).toBe(false);
    expect(events.filter((e) => e.type === "result").map((e) => e.data.id)).toEqual([old.id]);

    // Частичный сбой: клип удалился, а оригинал упал с EACCES → после рестарта второй проход дочищает оригинал.
    const partial = await t.readyVideo({ readyDaysAgo: 15, prompt: "частичный сбой" });
    const videoDir = path.dirname(path.join(t.config.files.dir, partial.originalKey!));
    try {
      await chmod(videoDir, 0o555);
      expect(await expireOldVideos(t.deps)).toBe(0);
      expect(await t.exists(partial.clipKey!)).toBe(false);
      expect(await t.exists(partial.originalKey!)).toBe(true);
      expect((await t.resultRow(partial.id))!.fileExpiredAt).toBeNull();
    } finally {
      await chmod(videoDir, 0o755);
    }
    const restarted2 = createTestApp(t.db, {
      clock: t.clock,
      config: testConfig({ databaseUrl: testDb.current.url, publicBaseUrl: BASE, videoRetentionDays: 14 }),
    });
    expect(await expireOldVideos(restarted2.deps)).toBe(1);
    expect(await t.exists(partial.originalKey!)).toBe(false);
    expect((await t.resultRow(partial.id))!.fileExpiredAt).toBeInstanceOf(Date);
  });

  it("POST /api/references/from-result при уже удалённом с диска файле видео (гонка с expireOneVideo) возвращает 409/422, а не 500", async () => {
    const t = await setup(14);
    const racing = await t.readyVideo({ readyDaysAgo: 15, prompt: "гонка очистки" });
    // Имитируем момент, когда expireOneVideo уже стёр файл с диска, но ещё не обновил fileExpiredAt в БД
    await deleteFiles(t.deps.config, [racing.originalKey!]);

    const res = await t.app.request("/api/references/from-result", jsonRequest(t.me.headers, { resultId: racing.id }));
    expect([409, 422]).toContain(res.status);
    const body = await res.json();
    expect(body.message).toMatch(/видео.*недоступн/i);
  });

  it("Audit12 Task11: expireOneVideo после удаления файлов ждёт снятия короткой блокировки строки (FOR UPDATE), а не пропускает до завтра", async () => {
    const t = await setup(14);
    const locked = await t.readyVideo({ readyDaysAgo: 15, prompt: "временно заблокированное видео" });

    let lockAcquired!: () => void;
    const lockedReady = new Promise<void>((r) => (lockAcquired = r));

    const holder = withTransaction(t.db, async (tx) => {
      await tx.execute(sql`SELECT id FROM results WHERE id = ${locked.id} FOR UPDATE`);
      lockAcquired();
      // Держим блокировку дольше, чем время удаления файлов и быстрого повтора skipLocked
      await new Promise((r) => setTimeout(r, 200));
    });

    await lockedReady;
    const expiredCount = await expireOldVideos(t.deps);
    await holder;

    expect(expiredCount).toBe(1);
    const row = await t.resultRow(locked.id);
    expect(row!.fileExpiredAt).toBeInstanceOf(Date);
    expect(row!.originalKey).toBeNull();
    expect(row!.clipKey).toBeNull();
    expect(await t.exists(locked.originalKey!)).toBe(false);
    expect(await t.exists(locked.clipKey!)).toBe(false);
  });
});
