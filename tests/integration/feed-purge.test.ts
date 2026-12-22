import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { characterSheets, creditOperations, generationReferences, generations, providerTasks, references, results } from "@server/db/schema";
import { newId } from "@server/db/ids";
import { deleteFiles, fileKey, jpegCopyKey, readFile, saveFile } from "@server/files";
import { createDeletedResultsPurge, PURGE_FIRST_DELAY_MS, PURGE_INTERVAL_MS, purgeDeletedResults } from "@server/feed/purge";
import { acceptProviderEvents } from "@server/generation/accept";
import { dataUrisForGeneration, videoInputsForGeneration } from "@server/references/resolve";
import { madeInStudio } from "@server/shares/origin";
import { CHARACTER_SHEET_MODEL_ID } from "@shared/api/character-sheets";
import { CROP_MODEL_ID } from "@shared/api/edit-kinds";
import { feedPageSchema } from "@shared/api/feed";
import { referenceSchema, uploadedReferencesPageSchema } from "@shared/api/references";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Окончательное удаление: раз в сутки стираются работы, удалённые больше срока назад (по умолчанию 30 дней), —
// строка и все файлы. Генерации, которые брали такую работу референсом или кадром, открываются и повторяются как прежде:
// референс получает свою копию файла. Неиспользованные референсы и пометка карты персонажа стираются вместе с работой.

const testDb = useTestDatabase();
const DAY = 86_400_000;

type Session = Awaited<ReturnType<typeof loginAs>>;

const picture = (width: number, height: number, color: string) =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const { app, deps } = createTestApp(db, { clock });
  const me = await loginAs(db, { balance: 100_000 });
  // База общая на файл, а уборка — на всех: удалённое прошлыми тестами стирается заранее, чтобы не мешать счёту.
  await purgeDeletedResults({ ...deps, config: { ...deps.config, deletedResultsRetentionDays: 0 } });

  const launch = (patch: Parameters<typeof launchBody>[0] = {}, session: Session = me) =>
    app.request("/api/generations", jsonRequest(session.headers, launchBody(patch)));
  const fromResult = async (resultId: string, frame?: "last") => {
    const response = await app.request("/api/references/from-result", jsonRequest(me.headers, { resultId, ...(frame ? { frame } : {}) }));
    expect(response.status).toBe(201);
    return referenceSchema.parse(await response.json());
  };

  /** Готовая картинка: запуск и приём, как от провайдера. */
  async function readyResult(color = "#c84", session: Session = me) {
    const created = await (await launch({ count: 1 }, session)).json();
    const [generation] = await db.update(generations).set({ status: "running" }).where(eq(generations.id, created.generation.id)).returning();
    await db.insert(providerTasks).values({
      id: newId(),
      generationId: generation!.id,
      provider: generation!.provider,
      attempt: 1,
      variantIndex: null,
      idempotencyKey: generation!.providerTaskId,
      externalId: generation!.providerTaskId,
      status: "running",
      keySetId: generation!.keySetId,
    });
    const png = await picture(640, 480, color);
    await acceptProviderEvents(deps, [
      { kind: "image", taskId: generation!.providerTaskId, imageId: crypto.randomUUID(), url: `data:image/png;base64,${png.toString("base64")}`, costUsd: 0.01 },
    ]);
    const [row] = await db.select().from(results).where(eq(results.generationId, generation!.id));
    expect(row!.status).toBe("ready");
    return row!;
  }

  /** Готовое видео 640×360 со всеми файлами: ролик, превью, миниатюра, клип и последний кадр своего цвета. */
  async function readyVideo(color = "#d22") {
    const row = await readyResult();
    const originalKey = fileKey(me.user.id, "video", crypto.randomUUID(), "mp4");
    const clipKey = fileKey(me.user.id, "clip", crypto.randomUUID(), "mp4");
    const lastFrameKey = fileKey(me.user.id, "frame", crypto.randomUUID(), "png");
    await saveFile(deps.config, originalKey, Buffer.from("video"), "video/mp4");
    await saveFile(deps.config, clipKey, Buffer.from("clip"), "video/mp4");
    await saveFile(deps.config, lastFrameKey, await picture(640, 360, color), "image/png");
    const [video] = await db
      .update(results)
      .set({ kind: "video", width: 640, height: 360, originalKey, clipKey, lastFrameKey, durationMs: 5000, hasAudio: true, mime: "video/mp4" })
      .where(eq(results.id, row.id))
      .returning();
    return video!;
  }

  /** Удалить из ленты и состарить пометку на `days` дней. */
  async function deleteDaysAgo(id: string, days: number) {
    expect((await app.request(`/api/results/${id}`, { method: "DELETE", headers: me.headers })).status).toBe(200);
    await db.update(results).set({ deletedAt: new Date(clock.ms() - days * DAY) }).where(eq(results.id, id));
  }

  const resultFiles = (row: typeof results.$inferSelect) =>
    [row.originalKey, row.previewKey, row.middleKey, row.thumbKey, row.clipKey, row.lastFrameKey].filter((key): key is string => key !== null);
  const exists = async (key: string) => (await readFile(deps.config, key)) !== null;
  const resultRow = async (id: string) => (await db.select().from(results).where(eq(results.id, id)))[0];
  const uploadedIds = async () =>
    uploadedReferencesPageSchema.parse(await (await app.request("/api/references?limit=100", { headers: me.headers })).json()).items.map((item) => item.id);
  const details = async (generationId: string) => {
    const response = await app.request(`/api/generations/${generationId}`, { headers: me.headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const fileOk = async (url: string) => (await app.request(url, { headers: me.headers })).status === 200;

  return { db, app, deps, clock, me, launch, fromResult, readyResult, readyVideo, deleteDaysAgo, resultFiles, exists, resultRow, uploadedIds, details, fileOk };
}

const decode = (dataUri: string) => sharp(Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64"));

describe("окончательное удаление работ", () => {
  it("стирает работы, удалённые больше срока назад, со всеми файлами; свежие удалённые и живые не трогает; генерация и кредиты остаются", async () => {
    const t = await setup();
    const oldImage = await t.readyResult();
    const oldVideo = await t.readyVideo();
    const recent = await t.readyResult();
    const alive = await t.readyResult();
    await t.deleteDaysAgo(oldImage.id, 31);
    await t.deleteDaysAgo(oldVideo.id, 31);
    await t.deleteDaysAgo(recent.id, 29);
    const operationsBefore = await t.db.select().from(creditOperations).where(eq(creditOperations.userId, t.me.user.id));

    expect(await purgeDeletedResults(t.deps)).toBe(2);

    expect(await t.resultRow(oldImage.id)).toBeUndefined();
    expect(await t.resultRow(oldVideo.id)).toBeUndefined();
    expect(oldImage.middleKey).not.toBeNull();
    expect(t.resultFiles(oldVideo)).toHaveLength(6);
    for (const key of [...t.resultFiles(oldImage), ...t.resultFiles(oldVideo)]) expect(await t.exists(key), key).toBe(false);

    for (const kept of [recent, alive]) {
      expect(await t.resultRow(kept.id)).toBeDefined();
      for (const key of t.resultFiles(kept)) expect(await t.exists(key), key).toBe(true);
    }
    const [generation] = await t.db.select().from(generations).where(eq(generations.id, oldImage.generationId));
    expect(generation).toBeDefined();
    expect(await t.db.select().from(creditOperations).where(eq(creditOperations.userId, t.me.user.id))).toEqual(operationsBefore);

    // Повторный проход ничего не находит.
    expect(await purgeDeletedResults(t.deps)).toBe(0);
  });

  it("лёгкая копия JPEG для скачивания стирается вместе с работой", async () => {
    const t = await setup();
    const image = await t.readyResult();
    expect((await t.app.request(`/api/results/${image.id}/download?format=jpeg`, { headers: t.me.headers })).headers.get("content-type")).toBe("image/jpeg");
    const copyKey = jpegCopyKey(image.originalKey!);
    expect(await t.exists(copyKey)).toBe(true);
    await t.deleteDaysAgo(image.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.exists(copyKey)).toBe(false);
  });

  it("срок — из настройки", async () => {
    const t = await setup();
    const work = await t.readyResult();
    await t.deleteDaysAgo(work.id, 8);
    expect(await purgeDeletedResults({ ...t.deps, config: { ...t.deps.config, deletedResultsRetentionDays: 10 } })).toBe(0);
    expect(await purgeDeletedResults({ ...t.deps, config: { ...t.deps.config, deletedResultsRetentionDays: 7 } })).toBe(1);
  });

  it("«Вернуть» работает, пока срок не прошёл; после — 404, даже если уборки ещё не было", async () => {
    const t = await setup();
    const fresh = await t.readyResult();
    const expired = await t.readyResult();
    await t.deleteDaysAgo(fresh.id, 29);
    await t.deleteDaysAgo(expired.id, 31);
    const restore = (id: string) => t.app.request(`/api/results/${id}/restore`, { method: "POST", headers: t.me.headers });

    expect((await restore(fresh.id)).status).toBe(200);
    expect((await t.resultRow(fresh.id))!.deletedAt).toBeNull();
    expect((await restore(expired.id)).status).toBe(404);
    expect((await t.resultRow(expired.id))!.deletedAt).not.toBeNull();
  });

  it("работа-референс в генерации: генерация открывается и повторяется, референс не всплывает в «Загруженных»", async () => {
    const t = await setup();
    const work = await t.readyResult("#2a4");
    const ref = await t.fromResult(work.id);
    const launched = await t.launch({ referenceIds: [ref.id], count: 1 });
    expect(launched.status).toBe(201);
    const generationId: string = (await launched.json()).generation.id;
    await t.deleteDaysAgo(work.id, 31);

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.resultRow(work.id)).toBeUndefined();
    for (const key of t.resultFiles(work)) expect(await t.exists(key), key).toBe(false);

    const shown = (await t.details(generationId)).references;
    expect(shown.map((r: { id: string }) => r.id)).toEqual([ref.id]);
    expect(shown[0].width).toBe(work.width);
    expect(await t.fileOk(shown[0].thumbUrl)).toBe(true);

    // Провайдеру уходит та же картинка — из своей копии референса.
    for (const id of [generationId, (await (await t.launch({ referenceIds: [ref.id], count: 1 })).json()).generation.id]) {
      const [uri] = await dataUrisForGeneration(t.deps, id);
      expect(uri!.dataUri).toMatch(/^data:image\/webp;base64,/);
      const [, green] = (await decode(uri!.dataUri).stats()).channels;
      expect(green!.mean).toBeGreaterThan(120);
    }
    expect(await t.uploadedIds()).not.toContain(ref.id);
  });

  it("последний кадр видео в генерации видео: кадр открывается и уходит провайдеру после стирания ролика", async () => {
    const t = await setup();
    const video = await t.readyVideo("#d22");
    const frame = await t.fromResult(video.id, "last");
    const body = videoLaunchBody({ firstFrameId: frame.id }, { first: { id: frame.id, width: 640, height: 360 } });
    const launched = await t.app.request("/api/generations", jsonRequest(t.me.headers, body));
    expect(launched.status).toBe(201);
    const generationId: string = (await launched.json()).generation.id;
    await t.deleteDaysAgo(video.id, 31);

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.exists(video.lastFrameKey!)).toBe(false);

    const shown = (await t.details(generationId)).frames.first;
    expect(shown).toMatchObject({ id: frame.id, width: 640, height: 360 });
    expect(await t.fileOk(shown.thumbUrl)).toBe(true);

    const again = videoLaunchBody({ firstFrameId: frame.id }, { first: { id: frame.id, width: 640, height: 360 } });
    expect((await t.app.request("/api/generations", jsonRequest(t.me.headers, again))).status).toBe(201);
    const inputs = await videoInputsForGeneration(t.deps, generationId, { name: "elevenlabs", uploadMedia: () => Promise.reject(new Error("роликов нет")) });
    const picked = decode(inputs.frames[0]!.dataUri);
    expect([(await picked.metadata()).width, (await picked.metadata()).height]).toEqual([640, 360]);
    const [red, green] = (await picked.stats()).channels;
    expect(red!.mean).toBeGreaterThan(180);
    expect(green!.mean).toBeLessThan(80);
  });

  it("референс из стёртой работы, не взятый ни в одну генерацию, стирается вместе со своей миниатюрой", async () => {
    const t = await setup();
    const video = await t.readyVideo();
    const frame = await t.fromResult(video.id, "last");
    const [row] = await t.db.select().from(references).where(eq(references.id, frame.id));
    await t.deleteDaysAgo(video.id, 31);

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.db.select().from(references).where(eq(references.id, frame.id))).toEqual([]);
    expect(await t.exists(row!.thumbKey!)).toBe(false);
    // Такой id в новом запуске — понятная ошибка, а не сбой.
    expect((await t.launch({ referenceIds: [frame.id], count: 1 })).status).toBe(422);
  });

  it("карта персонажа-работа: пометка карты стирается; взятая в генерацию карта в ней работает", async () => {
    const t = await setup();
    const sheet = async () => {
      const work = await t.readyResult("#36c");
      const referenceId = newId();
      await t.db.insert(references).values({ id: referenceId, userId: t.me.user.id, source: "result", resultId: work.id, width: work.width, height: work.height });
      await t.db.insert(characterSheets).values({ referenceId, userId: t.me.user.id });
      return { work, referenceId };
    };
    const used = await sheet();
    const unused = await sheet();
    const launched = await t.launch({ referenceIds: [used.referenceId], count: 1 });
    expect(launched.status).toBe(201);
    const generationId: string = (await launched.json()).generation.id;
    await t.deleteDaysAgo(used.work.id, 31);
    await t.deleteDaysAgo(unused.work.id, 31);

    expect(await purgeDeletedResults(t.deps)).toBe(2);
    expect(await t.db.select().from(characterSheets).where(eq(characterSheets.userId, t.me.user.id))).toEqual([]);
    expect(await t.db.select().from(references).where(eq(references.id, unused.referenceId))).toEqual([]);
    expect(await t.uploadedIds()).not.toContain(used.referenceId);

    const [uri] = await dataUrisForGeneration(t.deps, generationId);
    const [, , blue] = (await decode(uri!.dataUri).stats()).channels;
    expect(blue!.mean).toBeGreaterThan(150);
    expect((await t.launch({ referenceIds: [used.referenceId], count: 1 })).status).toBe(201);
  });

  it("чужие работы и референсы не трогаются", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const theirs = await t.readyResult("#888", stranger);
    const mine = await t.readyResult();
    await t.deleteDaysAgo(mine.id, 31);
    await t.db.update(results).set({ deletedAt: new Date(t.clock.ms() - DAY) }).where(eq(results.id, theirs.id));

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.resultRow(theirs.id)).toBeDefined();
  });

  it("файла работы уже нет: работа всё равно стирается, генерация с её референсом открывается, проход не падает", async () => {
    const t = await setup();
    const work = await t.readyResult();
    const ref = await t.fromResult(work.id);
    const launched = await t.launch({ referenceIds: [ref.id], count: 1 });
    const generationId: string = (await launched.json()).generation.id;
    await deleteFiles(t.deps.config, [work.originalKey!]);
    await t.deleteDaysAgo(work.id, 31);

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.resultRow(work.id)).toBeUndefined();
    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ source: "upload", resultId: null });
    expect(row!.fileKey).not.toBeNull();
    const shown = (await t.details(generationId)).references;
    expect(shown.map((r: { id: string }) => r.id)).toEqual([ref.id]);
    expect(await t.fileOk(shown[0].thumbUrl)).toBe(true);
    expect(await purgeDeletedResults(t.deps)).toBe(0);
  });

  it("все работы генерации стёрты: лента и подробности генерации открываются без ошибок", async () => {
    const t = await setup();
    const work = await t.readyResult();
    await t.deleteDaysAgo(work.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);

    const feed = await t.app.request("/api/feed", { headers: t.me.headers });
    expect(feed.status).toBe(200);
    expect(feedPageSchema.parse(await feed.json()).items.map((item) => item.id)).not.toContain(work.id);
    const shown = await t.details(work.generationId);
    expect(shown.id).toBe(work.generationId);
    expect(shown.results).toEqual([]);
  });

  it("гонка с запуском: референс стёрт, пока запуск ждал его блокировки, — 422, кредиты не списаны, генерации нет", async () => {
    const t = await setup();
    const work = await t.readyResult();
    const ref = await t.fromResult(work.id);
    const generationsBefore = await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id));
    const operationsBefore = await t.db.select().from(creditOperations).where(eq(creditOperations.userId, t.me.user.id));

    // Уборка стирает неиспользованный референс и ещё не закоммитила: запуск видит его при проверке, но ждёт блокировку.
    const purgeTx = await testDb.current.pool.connect();
    try {
      await purgeTx.query("BEGIN");
      await purgeTx.query('DELETE FROM "references" WHERE id = $1', [ref.id]);
      const launching = t.launch({ referenceIds: [ref.id], count: 1 });
      for (let waited = 0; ; waited += 20) {
        const { rows } = await testDb.current.pool.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (rows[0].n > 0) break;
        if (waited > 5000) throw new Error("запуск не дошёл до блокировки референса");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await purgeTx.query("COMMIT");
      const response = await launching;
      expect(response.status).toBe(422);
      expect(JSON.stringify(await response.json())).toMatch(/Референс не найден/);
    } finally {
      purgeTx.release();
    }
    expect(await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id))).toHaveLength(generationsBefore.length);
    expect(await t.db.select().from(creditOperations).where(eq(creditOperations.userId, t.me.user.id))).toHaveLength(operationsBefore.length);
  });

  it("две копии сервера убирают одновременно: каждая работа стирается ровно один раз, без ошибок", async () => {
    const t = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const work = await t.readyResult();
      const ref = await t.fromResult(work.id);
      expect((await t.launch({ referenceIds: [ref.id], count: 1 })).status).toBe(201);
      await t.deleteDaysAgo(work.id, 31);
      ids.push(work.id);
    }
    const other = createTestApp(t.db, { clock: t.clock }).deps;

    const counts = await Promise.all([purgeDeletedResults(t.deps), purgeDeletedResults(other)]);
    expect(counts[0]! + counts[1]!).toBe(5);
    for (const id of ids) expect(await t.resultRow(id)).toBeUndefined();
    const detached = await t.db.select().from(references).where(and(eq(references.userId, t.me.user.id)));
    expect(detached).toHaveLength(5);
    for (const row of detached) {
      expect(row.resultId).toBeNull();
      expect(await t.exists(row.fileKey!)).toBe(true);
    }
  });

  it("расписание: первый проход вскоре после старта, дальше раз в сутки; после остановки проходов нет", async () => {
    const t = await setup();
    const timers = createManualTimers(t.clock);
    const purge = createDeletedResultsPurge({ ...t.deps, timers });
    const work = await t.readyResult();
    await t.deleteDaysAgo(work.id, 31);

    purge.start();
    expect(timers.pending().map((p) => p.ms)).toEqual([PURGE_FIRST_DELAY_MS]);
    timers.fireNext();
    await purge.idle();
    expect(await t.resultRow(work.id)).toBeUndefined();
    expect(timers.pending().map((p) => p.ms)).toEqual([PURGE_INTERVAL_MS]);

    const later = await t.readyResult();
    await t.deleteDaysAgo(later.id, 31);
    timers.fireNext();
    await purge.idle();
    expect(await t.resultRow(later.id)).toBeUndefined();

    await purge.stop();
    expect(timers.pending()).toEqual([]);
  });

  it("окончательная уборка исходной работы сохраняет студийное происхождение её правок (studioOrigin), но не помечает правки загрузок", async () => {
    const t = await setup();
    const studioOriginal = await t.readyResult("#48a");

    // Дочерняя правка (кадрирование) студийной работы
    const studioCropGenId = newId();
    const studioCropResId = newId();
    await t.db.insert(generations).values({
      id: studioCropGenId,
      providerTaskId: crypto.randomUUID(),
      userId: t.me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "кадр",
      modelId: CROP_MODEL_ID,
      kind: "image",
      params: { kind: "image", resolution: "640×480", aspect: "4:3", width: 640, height: 480 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: CROP_MODEL_ID,
      status: "completed",
      deadlineAt: t.clock.now(),
      sourceResultId: studioOriginal.id,
      createdAt: t.clock.now(),
    });
    await t.db.insert(results).values({
      id: studioCropResId,
      generationId: studioCropGenId,
      userId: t.me.user.id,
      variantIndex: 0,
      kind: "image",
      status: "ready",
      width: 640,
      height: 480,
      originalKey: studioOriginal.originalKey,
      previewKey: studioOriginal.previewKey,
      thumbKey: studioOriginal.thumbKey,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });

    // Цепочка из загруженного фото: upload -> firstCrop -> secondCrop
    const uploadedRefId = newId();
    await t.db.insert(references).values({
      id: uploadedRefId,
      userId: t.me.user.id,
      source: "upload",
      kind: "image",
      fileKey: `u/${t.me.user.id}/reference/${uploadedRefId}.webp`,
      width: 640,
      height: 480,
    });
    const uploadCrop1GenId = newId();
    const uploadCrop1ResId = newId();
    await t.db.insert(generations).values({
      id: uploadCrop1GenId,
      providerTaskId: crypto.randomUUID(),
      userId: t.me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "кадр загрузки 1",
      modelId: CROP_MODEL_ID,
      kind: "image",
      params: { kind: "image", resolution: "640×480", aspect: "4:3", width: 640, height: 480 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: CROP_MODEL_ID,
      status: "completed",
      deadlineAt: t.clock.now(),
      createdAt: t.clock.now(),
    });
    await t.db.insert(generationReferences).values({ generationId: uploadCrop1GenId, referenceId: uploadedRefId, role: "reference", position: 0 });
    await t.db.insert(results).values({
      id: uploadCrop1ResId,
      generationId: uploadCrop1GenId,
      userId: t.me.user.id,
      variantIndex: 0,
      kind: "image",
      status: "ready",
      width: 640,
      height: 480,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });
    const uploadCrop2GenId = newId();
    const uploadCrop2ResId = newId();
    await t.db.insert(generations).values({
      id: uploadCrop2GenId,
      providerTaskId: crypto.randomUUID(),
      userId: t.me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "кадр загрузки 2",
      modelId: CROP_MODEL_ID,
      kind: "image",
      params: { kind: "image", resolution: "640×480", aspect: "4:3", width: 640, height: 480 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: CROP_MODEL_ID,
      status: "completed",
      deadlineAt: t.clock.now(),
      sourceResultId: uploadCrop1ResId,
      createdAt: t.clock.now(),
    });
    await t.db.insert(results).values({
      id: uploadCrop2ResId,
      generationId: uploadCrop2GenId,
      userId: t.me.user.id,
      variantIndex: 0,
      kind: "image",
      status: "ready",
      width: 640,
      height: 480,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });

    await t.deleteDaysAgo(studioOriginal.id, 31);
    await t.deleteDaysAgo(uploadCrop1ResId, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(2);

    // sourceResultId обнулился у обеих дочерних генераций, но студийная правка сохранила право публикации!
    const [studioChildGen] = await t.db.select().from(generations).where(eq(generations.id, studioCropGenId));
    expect(studioChildGen!.sourceResultId).toBeNull();
    expect(await madeInStudio(t.db, studioCropResId)).toBe(true);

    // Правка загрузки НЕ получила studioOrigin и по-прежнему запрещена к публикации.
    const [uploadChildGen] = await t.db.select().from(generations).where(eq(generations.id, uploadCrop2GenId));
    expect(uploadChildGen!.sourceResultId).toBeNull();
    expect(await madeInStudio(t.db, uploadCrop2ResId)).toBe(false);
  });

  it("карта персонажа по референсам студийных работ сохраняет madeInStudio и право на публикацию после очистки исходника, а смешанная с загрузкой — нет", async () => {
    const t = await setup();
    const studioA = await t.readyResult("#48a");
    const studioB = await t.readyResult("#8a4");
    const refA = await t.fromResult(studioA.id);
    const refB = await t.fromResult(studioB.id);

    // Карта персонажа из двух студийных работ (через generation_references, sourceResultId = null)
    const pureSheetGenId = newId();
    const pureSheetResId = newId();
    await t.db.insert(generations).values({
      id: pureSheetGenId,
      providerTaskId: crypto.randomUUID(),
      userId: t.me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "карта персонажа студийная",
      modelId: CHARACTER_SHEET_MODEL_ID,
      kind: "image",
      params: { kind: "image", resolution: "1024×1024", aspect: "1:1", width: 1024, height: 1024 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: CHARACTER_SHEET_MODEL_ID,
      status: "completed",
      deadlineAt: t.clock.now(),
      createdAt: t.clock.now(),
    });
    await t.db.insert(generationReferences).values([
      { generationId: pureSheetGenId, referenceId: refA.id, role: "reference", position: 0 },
      { generationId: pureSheetGenId, referenceId: refB.id, role: "reference", position: 1 },
    ]);
    await t.db.insert(results).values({
      id: pureSheetResId,
      generationId: pureSheetGenId,
      userId: t.me.user.id,
      variantIndex: 0,
      kind: "image",
      status: "ready",
      width: 1024,
      height: 1024,
      originalKey: studioB.originalKey,
      previewKey: studioB.previewKey,
      thumbKey: studioB.thumbKey,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });

    // Смешанная карта: студийная работа + загруженное фото
    const uploadedRefId = newId();
    await t.db.insert(references).values({
      id: uploadedRefId,
      userId: t.me.user.id,
      source: "upload",
      kind: "image",
      fileKey: `u/${t.me.user.id}/reference/${uploadedRefId}.webp`,
      width: 640,
      height: 480,
    });
    const mixedSheetGenId = newId();
    const mixedSheetResId = newId();
    await t.db.insert(generations).values({
      id: mixedSheetGenId,
      providerTaskId: crypto.randomUUID(),
      userId: t.me.user.id,
      clientId: crypto.randomUUID(),
      prompt: "карта персонажа смешанная",
      modelId: CHARACTER_SHEET_MODEL_ID,
      kind: "image",
      params: { kind: "image", resolution: "1024×1024", aspect: "1:1", width: 1024, height: 1024 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: CHARACTER_SHEET_MODEL_ID,
      status: "completed",
      deadlineAt: t.clock.now(),
      createdAt: t.clock.now(),
    });
    await t.db.insert(generationReferences).values([
      { generationId: mixedSheetGenId, referenceId: refA.id, role: "reference", position: 0 },
      { generationId: mixedSheetGenId, referenceId: uploadedRefId, role: "reference", position: 1 },
    ]);
    await t.db.insert(results).values({
      id: mixedSheetResId,
      generationId: mixedSheetGenId,
      userId: t.me.user.id,
      variantIndex: 0,
      kind: "image",
      status: "ready",
      width: 1024,
      height: 1024,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });

    expect(await madeInStudio(t.db, pureSheetResId)).toBe(true);
    expect(await madeInStudio(t.db, mixedSheetResId)).toBe(false);

    // Очищаем исходник studioA: releaseResultReferences переводит refA в source='upload', resultId=null
    await t.deleteDaysAgo(studioA.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);

    // Студийная карта персонажа сохранила madeInStudio === true и право на публикацию!
    expect(await madeInStudio(t.db, pureSheetResId)).toBe(true);
    // Смешанная карта осталась false!
    expect(await madeInStudio(t.db, mixedSheetResId)).toBe(false);
  });

  it("очистка всех результатов правки кистью удаляет осиротевший PNG маски кисти и снимает maskKey из params", async () => {
    const t = await setup();
    const first = await t.readyResult("#48a");
    // Добавляем второй результат той же генерации и прикрепляем маску кисти в generations.params.edit.maskKey.
    const secondId = newId();
    const maskKey = fileKey(t.me.user.id, "mask", newId(), "png");
    await saveFile(t.deps.config, maskKey, await picture(64, 64, "#fff"), "image/png");
    await t.db.insert(results).values({
      id: secondId,
      generationId: first.generationId,
      userId: t.me.user.id,
      variantIndex: 1,
      kind: "image",
      status: "ready",
      width: first.width,
      height: first.height,
      createdAt: t.clock.now(),
      readyAt: t.clock.now(),
    });
    await t.db
      .update(generations)
      .set({
        count: 2,
        pricePerImage: 10,
        priceTotal: 20,
        params: {
          kind: "image",
          resolution: "1K",
          aspect: "4:3",
          width: first.width,
          height: first.height,
          edit: { maskKey, keepRest: true },
        },
      })
      .where(eq(generations.id, first.generationId));

    // Очищаем первый результат — второй ещё жив, поэтому маска и maskKey должны остаться.
    await t.deleteDaysAgo(first.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.exists(maskKey)).toBe(true);
    const [genMid] = await t.db.select().from(generations).where(eq(generations.id, first.generationId));
    expect((genMid!.params as { edit?: { maskKey?: string; keepRest?: boolean } }).edit).toMatchObject({ maskKey, keepRest: true });

    // Очищаем последний результат — маска должна удалиться с диска, а maskKey сняться из params.edit.
    await t.deleteDaysAgo(secondId, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.exists(maskKey)).toBe(false);
    const [genAfter] = await t.db.select().from(generations).where(eq(generations.id, first.generationId));
    const editAfter = (genAfter!.params as { edit?: { maskKey?: string; keepRest?: boolean } }).edit;
    expect(editAfter).toBeDefined();
    expect(editAfter!.maskKey).toBeUndefined();
    expect(editAfter!.keepRest).toBe(true);
    // Подробности генерации открываются без ошибок.
    expect((await t.details(first.generationId)).results).toEqual([]);
  });

  it("очистка всех результатов правки кистью не удаляет файл маски с диска, если на него ссылается другая генерация", async () => {
    const t = await setup();
    const first = await t.readyResult("#48a");
    const other = await t.readyResult("#8a4");
    const sharedMaskKey = fileKey(t.me.user.id, "mask", newId(), "png");
    await saveFile(t.deps.config, sharedMaskKey, await picture(64, 64, "#fff"), "image/png");
    for (const genId of [first.generationId, other.generationId]) {
      await t.db
        .update(generations)
        .set({
          params: {
            kind: "image",
            resolution: "1K",
            aspect: "4:3",
            width: 640,
            height: 480,
            edit: { maskKey: sharedMaskKey, keepRest: true },
          },
        })
        .where(eq(generations.id, genId));
    }

    await t.deleteDaysAgo(first.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    const [genFirst] = await t.db.select().from(generations).where(eq(generations.id, first.generationId));
    expect((genFirst!.params as { edit?: { maskKey?: string } }).edit?.maskKey).toBeUndefined();
    // Файл остаётся на диске, пока на него ссылается вторая генерация.
    expect(await t.exists(sharedMaskKey)).toBe(true);
  });

  it("если другая транзакция держит FOR UPDATE на generations (как accept.ts), purgeDeletedResults пропускает работу без зависания и дедлока", async () => {
    const t = await setup();
    const work = await t.readyResult("#48a");
    const maskKey = fileKey(t.me.user.id, "mask", newId(), "png");
    await saveFile(t.deps.config, maskKey, await picture(64, 64, "#fff"), "image/png");
    await t.db
      .update(generations)
      .set({
        params: {
          kind: "image",
          resolution: "1K",
          aspect: "4:3",
          width: work.width,
          height: work.height,
          edit: { maskKey, keepRest: true },
        },
      })
      .where(eq(generations.id, work.generationId));
    await t.deleteDaysAgo(work.id, 31);

    const holder = await testDb.current.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM generations WHERE id = $1 FOR UPDATE", [work.generationId]);
      // Не должен блокироваться на generations FOR UPDATE и не должен дедлочить с accept.ts.
      expect(await purgeDeletedResults(t.deps)).toBe(0);
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    expect(await t.resultRow(work.id)).toBeDefined();
    expect(await t.exists(maskKey)).toBe(true);

    // После снятия блокировки уборка штатно стирает работу и маску.
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.resultRow(work.id)).toBeUndefined();
    expect(await t.exists(maskKey)).toBe(false);
  });

  it("если одна работа в пачке заблокирована (SKIP LOCKED), остальные свободные работы в той же пачке всё равно стираются", async () => {
    const t = await setup();
    const lockedWork = await t.readyResult("#48a");
    const freeWork = await t.readyResult("#8a4");
    await t.deleteDaysAgo(lockedWork.id, 31);
    await t.deleteDaysAgo(freeWork.id, 31);

    const holder = await testDb.current.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM generations WHERE id = $1 FOR UPDATE", [lockedWork.generationId]);
      expect(await purgeDeletedResults(t.deps)).toBe(1);
      expect(await t.resultRow(freeWork.id)).toBeUndefined();
      expect(await t.resultRow(lockedWork.id)).toBeDefined();
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }

    expect(await purgeDeletedResults(t.deps)).toBe(1);
    expect(await t.resultRow(lockedWork.id)).toBeUndefined();
  });

  it("очистка работы с несколькими дочерними студийными генерациями детерминированно блокирует и помечает studioOrigin у всех дочерних", async () => {
    const t = await setup();
    const studioOriginal = await t.readyResult("#48a");
    const childResultIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const childGenId = newId();
      const childResId = newId();
      await t.db.insert(generations).values({
        id: childGenId,
        providerTaskId: crypto.randomUUID(),
        userId: t.me.user.id,
        clientId: crypto.randomUUID(),
        prompt: `кадр ${i}`,
        modelId: CROP_MODEL_ID,
        kind: "image",
        params: { kind: "image", resolution: "640×480", aspect: "4:3", width: 640, height: 480 },
        count: 1,
        pricePerImage: 0,
        priceTotal: 0,
        priceVersion: CROP_MODEL_ID,
        status: "completed",
        deadlineAt: t.clock.now(),
        sourceResultId: studioOriginal.id,
        createdAt: t.clock.now(),
      });
      await t.db.insert(results).values({
        id: childResId,
        generationId: childGenId,
        userId: t.me.user.id,
        variantIndex: 0,
        kind: "image",
        status: "ready",
        width: 640,
        height: 480,
        originalKey: studioOriginal.originalKey,
        previewKey: studioOriginal.previewKey,
        thumbKey: studioOriginal.thumbKey,
        createdAt: t.clock.now(),
        readyAt: t.clock.now(),
      });
      childResultIds.push(childResId);
    }

    await t.deleteDaysAgo(studioOriginal.id, 31);
    expect(await purgeDeletedResults(t.deps)).toBe(1);
    for (const childResId of childResultIds) {
      expect(await madeInStudio(t.db, childResId)).toBe(true);
    }
  });
});
