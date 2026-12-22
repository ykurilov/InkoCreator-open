import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, gt, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "@server/deps";
import type { AppEvent } from "@server/events/index";
import * as imageEditModule from "@server/image-edit/edit";
import { EditImageError } from "@server/image-edit/pixels";
import { acceptEdit, EDIT_MAX_ATTEMPTS, EDIT_SAVE_SLOTS, editSavesSettled, MAX_USER_EDIT_SAVES, resumeEditSaves, stopEditSaves, takeEditSaves, wakeEditSaves } from "@server/image-edit/index";
import { assertRoomForWorks } from "@server/generation/active-limit";
import { withTransaction } from "@server/db/client";
import { newId } from "@server/db/ids";
import { creditOperations, editSaves, generations, results } from "@server/db/schema";
import { readFile, saveFile, saveResultImage } from "@server/files/index";
import { COLOR_MODEL_ID, imageEditResponseSchema } from "@shared/api/image-edit";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// «Сохранить» в «Редакторе» — в фоне: работа сразу в ленте («Сохраняю…»), файл считается после ответа. Перезапуск
// сервера посреди сохранения правку не теряет: работу доделает следующий проход (своя или другая копия сервера);
// безнадёжная (картинка не читается, попытки или срок вышли) честно падает, без денег — правка бесплатная.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});
// Очередь общая: что тест оставил ждать, доделать до следующего.
afterEach(async () => {
  await editSavesSettled();
  await resumeEditSaves(deps);
  await editSavesSettled();
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");
const photo = () => sharp(ASTRONAUT).resize(640, 480, { fit: "fill" }).png().toBuffer();
const RECIPE = { v: 2 as const, global: { temperature: 60, shadows: 30 } };

async function work(userId: string, data: Buffer) {
  const resultId = newId();
  const generationId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data });
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: "астронавт",
    modelId: "gpt-image-2.5-flare",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now });
  return { id: resultId, ...saved };
}

/** Картинка, у которой цел заголовок, а данные обрезаны: размер читается, посчитать правку нельзя. */
async function brokenWork(userId: string) {
  const source = await work(userId, await photo());
  const whole = await photo();
  await saveFile(deps.config, source.originalKey, whole.subarray(0, Math.floor(whole.length / 3)), "image/png");
  return source;
}

const post = (session: Session, body: unknown) => app.request("/api/image-edits", jsonRequest(session.headers, body));
const edit = (sourceResultId: string, change: object, clientId: string = crypto.randomUUID()) => ({ clientId, sourceResultId, ...change });
const rowsOf = async (resultId: string) => {
  const [row] = await testDb.current.db
    .select({ generation: generations, result: results })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(eq(results.id, resultId));
  return row!;
};
/** Ключи всех файлов человека в хранилище. */
const filesOf = (userId: string) =>
  readdirSync(path.resolve(deps.config.files.dir, "u", userId), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(deps.config.files.dir, path.join(entry.parentPath, entry.name)))
    .sort();
const savesOf = (generationId: string) => testDb.current.db.select().from(editSaves).where(eq(editSaves.generationId, generationId));
const listen = (userId: string) => {
  const events: AppEvent[] = [];
  deps.bus.subscribe(userId, (event) => events.push(event));
  return events;
};

/** Правка принята и ждёт в очереди: в базе работа «Сохраняю…» и запись о сохранении, ни одна копия её ещё не взяла. */
async function acceptedOnly(userId: string, sourceResultId: string) {
  const accepted = await acceptEdit(deps, userId, { resultId: sourceResultId }, { recipe: RECIPE }, { clientId: crypto.randomUUID(), requestHash: crypto.randomUUID() });
  if (accepted.status !== "ok") throw new Error(accepted.status === "error" ? accepted.message : "duplicate");
  return accepted;
}
const setSave = (generationId: string, values: Partial<typeof editSaves.$inferInsert>) =>
  testDb.current.db.update(editSaves).set(values).where(eq(editSaves.generationId, generationId));
const staleLease = (generationId: string) => setSave(generationId, { leaseUntil: new Date(Date.now() - 1000) });
const pastDeadline = (generationId: string) => testDb.current.db.update(generations).set({ deadlineAt: new Date(Date.now() - 1000) }).where(eq(generations.id, generationId));
/** Сколько сохранений сейчас считают копии (взяты, не закончены). */
const busy = async () => (await testDb.current.db.select().from(editSaves).where(and(gt(editSaves.attempts, 0), gt(editSaves.leaseUntil, new Date())))).length;

describe("«Сохранить» в фоне", () => {
  it("ответ сразу: работа «Сохраняю…» нужного размера; файл готов в фоне, лента узнаёт об этом событием", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await work(me.user.id, await photo());
    const events = listen(me.user.id);

    const response = await post(me, edit(source.id, { recipe: RECIPE, frame: { left: 0, top: 0, width: 320, height: 240 } }));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ status: "pending", width: 320, height: 240, modelId: COLOR_MODEL_ID, previewUrl: null });
    expect(events.filter((e) => e.type === "result").map((e) => e.data)).toContainEqual(expect.objectContaining({ id: result.id, status: "pending" }));

    await editSavesSettled();
    const { generation, result: row } = await rowsOf(result.id);
    expect(generation).toMatchObject({ status: "completed", priceTotal: 0, sourceResultId: source.id, provider: "local" });
    expect(row).toMatchObject({ status: "ready", width: 320, height: 240 });
    expect((await sharp((await readFile(deps.config, row.originalKey!))!.data).metadata()).width).toBe(320);
    expect(await savesOf(generation.id)).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: "result", data: expect.objectContaining({ id: result.id, status: "ready" }) }));
    expect(events).toContainEqual({ type: "generation", data: expect.objectContaining({ id: generation.id, status: "completed" }) });
    const ops = await testDb.current.db.select().from(creditOperations).where(eq(creditOperations.generationId, generation.id));
    expect(ops).toEqual([]);
  });

  it("повтор с тем же clientId — та же работа и пока сохраняется, и после; другая правка с тем же ключом — отказ", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const body = edit(source.id, { recipe: RECIPE });

    const first = imageEditResponseSchema.parse(await (await post(me, body)).json()).result;
    const again = await post(me, body);
    expect([200, 201]).toContain(again.status);
    expect(imageEditResponseSchema.parse(await again.json()).result.id).toBe(first.id);

    await editSavesSettled();
    const later = imageEditResponseSchema.parse(await (await post(me, body)).json()).result;
    expect(later).toMatchObject({ id: first.id, status: "ready" });

    const other = await post(me, { ...body, recipe: { v: 2, global: { temperature: -40 } } });
    expect(other.status).toBe(409);
    // Экран по статусу прежней работы решает, что сказать: она в ленте или не сохранилась.
    expect(await other.json()).toMatchObject({ error: "idempotency_conflict", earlierStatus: "ready" });
    const all = await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id));
    expect(all).toHaveLength(1);
  });

  it("картинка не считается — работа честно падает с понятной причиной, без денег; правку можно продолжить", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await brokenWork(me.user.id);

    const clientId = crypto.randomUUID();
    const response = await post(me, edit(source.id, { recipe: RECIPE }, clientId));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    expect(result.status).toBe("pending");

    await editSavesSettled();
    const { generation, result: row } = await rowsOf(result.id);
    expect(generation.status).toBe("failed");
    expect(row.status).toBe("failed");
    expect(await savesOf(generation.id)).toEqual([]);
    expect(await testDb.current.db.select().from(creditOperations).where(eq(creditOperations.generationId, generation.id))).toEqual([]);

    const feed = await (await app.request("/api/feed", { headers: me.headers })).json();
    const card = feed.items.find((item: { id: string }) => item.id === result.id);
    expect(card.failure.message).toMatch(/правк/i);
    const details = await (await app.request(`/api/generations/${generation.id}`, { headers: me.headers })).json();
    expect(details.params.recipe).toMatchObject({ global: { temperature: 60 } });
    expect(details.color?.source?.id).toBe(source.id);

    // Ответ на первое «Сохранить» потерялся, человек изменил правку: тот же ключ — отказ, но со статусом прежней работы.
    const changed = await post(me, edit(source.id, { recipe: { v: 2, global: { temperature: -40 } } }, clientId));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: "idempotency_conflict", earlierStatus: "failed" });
  });

  it("сервер перезапустился посреди сохранения — следующий проход доделывает работу", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);
    // Другая копия взяла работу и держит аренду — её никто не перехватывает.
    await setSave(accepted.generationId, { attempts: 1, leaseUntil: new Date(Date.now() + 30_000) });
    expect(await resumeEditSaves(deps)).toBe(0);
    expect((await rowsOf(accepted.resultId)).result.status).toBe("pending");

    // Копия ушла: аренда истекла.
    await staleLease(accepted.generationId);
    expect(await resumeEditSaves(deps)).toBe(1);
    await editSavesSettled();
    const { generation, result } = await rowsOf(accepted.resultId);
    expect(generation.status).toBe("completed");
    expect(result.status).toBe("ready");
    expect(await savesOf(generation.id)).toEqual([]);
  });

  it("две копии сервера после выкладки берут брошенную работу только одной", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);

    const claimed = await Promise.all([resumeEditSaves(deps), resumeEditSaves(deps)]);
    expect(claimed[0]! + claimed[1]!).toBe(1);
    await editSavesSettled();
    expect((await rowsOf(accepted.resultId)).result.status).toBe("ready");
  });

  it("две попытки одной правки (аренду перехватили) — у готовой работы всегда целые файлы", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await sharp(ASTRONAUT).resize(2400, 1800, { fit: "fill" }).png().toBuffer());
    const accepted = await acceptedOnly(me.user.id, source.id);

    expect(await takeEditSaves(deps)).toBe(1);
    // Копия не продлила аренду (сбой базы) — другая взяла ту же работу, пока первая ещё считает.
    await staleLease(accepted.generationId);
    expect(await takeEditSaves(deps)).toBe(1);
    await editSavesSettled();

    const { result } = await rowsOf(accepted.resultId);
    expect(result.status).toBe("ready");
    for (const key of [result.originalKey!, result.previewKey!, result.thumbKey!]) expect(await readFile(deps.config, key)).not.toBeNull();
    expect(await savesOf(accepted.generationId)).toEqual([]);
  });

  it("запись готовой правки сорвалась — файлов этой попытки не остаётся; повторная попытка сохраняет", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);
    // База один раз отказывает в записи готовой правки; освободившееся место сразу берёт её снова.
    await testDb.current.db.execute(sql`create sequence edit_refusals`);
    await testDb.current.db.execute(
      sql.raw(`create function refuse_edit_ready() returns trigger language plpgsql as $$ begin
        if new.id = '${accepted.resultId}' and new.status = 'ready' and nextval('edit_refusals') = 1 then raise exception 'отказ базы'; end if;
        return new; end $$`),
    );
    await testDb.current.db.execute(sql`create trigger refuse_edit_ready before update on results for each row execute function refuse_edit_ready()`);
    try {
      expect(await takeEditSaves(deps)).toBe(1);
      await editSavesSettled();
    } finally {
      await testDb.current.db.execute(sql`drop trigger refuse_edit_ready on results`);
      await testDb.current.db.execute(sql`drop function refuse_edit_ready()`);
      await testDb.current.db.execute(sql`drop sequence edit_refusals`);
    }
    const { result, generation } = await rowsOf(accepted.resultId);
    expect(result.status).toBe("ready");
    expect(generation.status).toBe("completed");
    expect(filesOf(me.user.id)).toEqual([source.originalKey, source.previewKey, source.middleKey, source.thumbKey, result.originalKey!, result.previewKey!, result.middleKey!, result.thumbKey!].sort());
  });

  it("много сохранений разом — копия считает не больше своих мест, остальные ждут в очереди и тоже готовы", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const queued = [];
    for (let i = 0; i < EDIT_SAVE_SLOTS + 3; i++) queued.push(await acceptedOnly(me.user.id, source.id));
    // Одна ждала в очереди дольше срока попытки: ожидание не считается.
    await pastDeadline(queued.at(-1)!.generationId);

    expect(await resumeEditSaves(deps)).toBe(EDIT_SAVE_SLOTS);
    let settled = false;
    const all = editSavesSettled().then(() => (settled = true));
    while (!settled) {
      expect(await busy()).toBeLessThanOrEqual(EDIT_SAVE_SLOTS);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await all;
    for (const accepted of queued) expect((await rowsOf(accepted.resultId)).result.status).toBe("ready");
  });

  it("попытки кончились или зависшая попытка вышла за срок — работа падает, а не висит «Сохраняю…» вечно", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());

    const tired = await acceptedOnly(me.user.id, source.id);
    await setSave(tired.generationId, { attempts: EDIT_MAX_ATTEMPTS, leaseUntil: new Date(Date.now() - 1000) });
    const late = await acceptedOnly(me.user.id, source.id);
    await setSave(late.generationId, { attempts: 1, leaseUntil: new Date(Date.now() - 1000) });
    await pastDeadline(late.generationId);

    expect(await resumeEditSaves(deps)).toBe(0);
    for (const accepted of [tired, late]) {
      const { generation, result } = await rowsOf(accepted.resultId);
      expect(generation.status).toBe("failed");
      expect(result.status).toBe("failed");
      expect(await savesOf(generation.id)).toEqual([]);
    }
  });

  it("сохранение правки не занимает место в лимите работ «в работе»", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    await acceptedOnly(me.user.id, source.id);
    await acceptedOnly(me.user.id, source.id);
    const strict = { ...deps, config: { ...deps.config, maxActiveWorks: 1 } };
    await expect(withTransaction(deps.db, (tx) => assertRoomForWorks(strict, tx, me.user.id, 1))).resolves.toBeUndefined();
  });

  it("исходник удалён в корзину после принятия правки: фоновое сохранение завершается успешно, а новая правка по нему даёт 404", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);

    // Пользователь мягко удаляет исходник в корзину (файл ещё на диске).
    const del = await app.request(`/api/results/${source.id}`, { method: "DELETE", headers: me.headers });
    expect(del.status).toBe(200);

    // Новая правка по мягко удалённому исходнику всё так же запрещена (404).
    const fresh = await post(me, edit(source.id, { recipe: RECIPE }));
    expect(fresh.status).toBe(404);

    // Уже принятая фоновая правка доделывается успешно!
    expect(await resumeEditSaves(deps)).toBe(1);
    await editSavesSettled();
    const { generation, result } = await rowsOf(accepted.resultId);
    expect(generation.status).toBe("completed");
    expect(result.status).toBe("ready");
    expect(await readFile(deps.config, result.originalKey!)).not.toBeNull();
    expect(await savesOf(generation.id)).toEqual([]);
  });

  it("гонка closeHopelessSaves с продлением аренды: если рабочий процесс продлил leaseUntil или держит блокировку, правка не закрывается", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());

    // Случай 1: между начальным SELECT в closeHopelessSaves и входом в транзакцию рабочий процесс успел продлить leaseUntil.
    const raced = await acceptedOnly(me.user.id, source.id);
    await setSave(raced.generationId, { attempts: EDIT_MAX_ATTEMPTS, leaseUntil: new Date(Date.now() - 1000) });

    let renewed = false;
    const dbRenewedBeforeLock = new Proxy(deps.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            if (!renewed) {
              renewed = true;
              await target
                .update(editSaves)
                .set({ leaseUntil: new Date(Date.now() + 30_000) })
                .where(eq(editSaves.generationId, raced.generationId));
            }
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(await resumeEditSaves({ ...deps, db: dbRenewedBeforeLock })).toBe(0);
    expect((await rowsOf(raced.resultId)).generation.status).toBe("running");
    expect((await rowsOf(raced.resultId)).result.status).toBe("pending");
    expect(await savesOf(raced.generationId)).toHaveLength(1);

    // Случай 2: другая транзакция держит FOR UPDATE на строке edit_saves — SKIP LOCKED пропускает без блокировки и без закрытия.
    const lockedSave = await acceptedOnly(me.user.id, source.id);
    await setSave(lockedSave.generationId, { attempts: EDIT_MAX_ATTEMPTS, leaseUntil: new Date(Date.now() - 1000) });
    const holder = await testDb.current.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM edit_saves WHERE generation_id = $1 FOR UPDATE", [lockedSave.generationId]);
      expect(await resumeEditSaves(deps)).toBe(0);
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    expect((await rowsOf(lockedSave.resultId)).generation.status).toBe("running");
    expect((await rowsOf(lockedSave.resultId)).result.status).toBe("pending");
    expect(await savesOf(lockedSave.generationId)).toHaveLength(1);

    // Убираем за собой (чтобы afterEach не мешало): сбрасываем аренду в прошлое, и теперь closeHopelessSaves честно закрывает обе.
    await staleLease(raced.generationId);
    await staleLease(lockedSave.generationId);
    expect(await resumeEditSaves(deps)).toBe(0);
    expect((await rowsOf(raced.resultId)).generation.status).toBe("failed");
    expect((await rowsOf(lockedSave.resultId)).generation.status).toBe("failed");
  });

  it("зависшая попытка #1 после передачи аренды попытке #2 не закрывает и не удаляет работу #2 через giveUp", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);

    let firstEntered!: () => void;
    const onFirstEntered = new Promise<void>((r) => (firstEntered = r));
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => (releaseFirst = r));

    let secondEntered!: () => void;
    const onSecondEntered = new Promise<void>((r) => (secondEntered = r));
    let releaseSecond!: () => void;
    const holdSecond = new Promise<void>((r) => (releaseSecond = r));

    const realRender = imageEditModule.renderEdit;
    let call = 0;
    const spy = vi.spyOn(imageEditModule, "renderEdit").mockImplementation(async (data, plan, areas) => {
      call += 1;
      if (call === 1) {
        firstEntered();
        await holdFirst;
        throw new EditImageError("запоздалый сбой попытки 1");
      }
      secondEntered();
      await holdSecond;
      return realRender(data, plan, areas);
    });

    try {
      expect(await takeEditSaves(deps)).toBe(1);
      await onFirstEntered;

      // Аренда истекла — попытка #2 перехватывает работу (attempts = 2).
      await staleLease(accepted.generationId);
      expect(await takeEditSaves(deps)).toBe(1);
      await onSecondEntered;
      expect((await savesOf(accepted.generationId))[0]?.attempts).toBe(2);

      // Отпускаем попытку #1: она уходит в giveUp, но не имеет права закрыть работу #2 или удалить edit_saves.
      releaseFirst();
      await new Promise((r) => setTimeout(r, 80));

      const mid = await rowsOf(accepted.resultId);
      expect(mid.generation.status).toBe("running");
      expect(mid.result.status).toBe("pending");
      expect(await savesOf(accepted.generationId)).toHaveLength(1);
      expect((await savesOf(accepted.generationId))[0]?.attempts).toBe(2);

      // Отпускаем попытку #2 — работа штатно завершается.
      releaseSecond();
      await editSavesSettled();

      const done = await rowsOf(accepted.resultId);
      expect(done.generation.status).toBe("completed");
      expect(done.result.status).toBe("ready");
      expect(await readFile(deps.config, done.result.originalKey!)).not.toBeNull();
      expect(await savesOf(accepted.generationId)).toEqual([]);
    } finally {
      releaseFirst();
      releaseSecond();
      await editSavesSettled();
      spy.mockRestore();
    }
  });

  it("зависшая попытка #1 после передачи аренды попытке #2 не перезаписывает результат и не удаляет аренду в finishEdit", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);

    const redPng = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 220, g: 20, b: 20 } } }).png().toBuffer();
    const greenPng = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 20, g: 220, b: 20 } } }).png().toBuffer();

    let firstEntered!: () => void;
    const onFirstEntered = new Promise<void>((r) => (firstEntered = r));
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => (releaseFirst = r));

    let secondEntered!: () => void;
    const onSecondEntered = new Promise<void>((r) => (secondEntered = r));
    let releaseSecond!: () => void;
    const holdSecond = new Promise<void>((r) => (releaseSecond = r));

    let call = 0;
    const spy = vi.spyOn(imageEditModule, "renderEdit").mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        firstEntered();
        await holdFirst;
        return redPng;
      }
      secondEntered();
      await holdSecond;
      return greenPng;
    });

    try {
      expect(await takeEditSaves(deps)).toBe(1);
      await onFirstEntered;

      await staleLease(accepted.generationId);
      expect(await takeEditSaves(deps)).toBe(1);
      await onSecondEntered;

      // Попытка #1 завершает рендер и вызывает finishEdit раньше попытки #2, но аренда уже у #2.
      releaseFirst();
      await new Promise((r) => setTimeout(r, 150));

      const mid = await rowsOf(accepted.resultId);
      expect(mid.generation.status).toBe("running");
      expect(mid.result.status).toBe("pending");
      expect(await savesOf(accepted.generationId)).toHaveLength(1);
      expect((await savesOf(accepted.generationId))[0]?.attempts).toBe(2);
      // Файлы-сироты попытки #1 удалены.
      expect(filesOf(me.user.id)).toEqual([source.originalKey, source.previewKey, source.middleKey, source.thumbKey].sort());

      // Теперь завершает попытка #2 — сохраняется именно её зелёная картинка.
      releaseSecond();
      await editSavesSettled();

      const done = await rowsOf(accepted.resultId);
      expect(done.generation.status).toBe("completed");
      expect(done.result.status).toBe("ready");
      expect(await savesOf(accepted.generationId)).toEqual([]);
      const savedFile = await readFile(deps.config, done.result.originalKey!);
      const { channels } = await sharp(savedFile!.data).removeAlpha().stats();
      expect(channels[1]!.mean).toBeGreaterThan(200);
      expect(channels[0]!.mean).toBeLessThan(50);
      expect(filesOf(me.user.id)).toEqual(
        [source.originalKey, source.previewKey, source.middleKey, source.thumbKey, done.result.originalKey!, done.result.previewKey!, done.result.middleKey!, done.result.thumbKey!].sort(),
      );
    } finally {
      releaseFirst();
      releaseSecond();
      await editSavesSettled();
      spy.mockRestore();
    }
  });

  it("остановка сервера дожидается начатого сохранения и новых не берёт", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const accepted = await acceptedOnly(me.user.id, source.id);
    wakeEditSaves(deps);
    await stopEditSaves();
    expect((await rowsOf(accepted.resultId)).result.status).toBe("ready");

    const waiting = await acceptedOnly(me.user.id, source.id);
    expect(await takeEditSaves(deps)).toBe(0);
    expect((await rowsOf(waiting.resultId)).result.status).toBe("pending");
  });

  it("лимит активных сохранений на пользователя (MAX_USER_EDIT_SAVES): лишний POST получает 429 без вставки, после завершения снова принимается", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const otherSource = await work(other.user.id, await photo());

    // Заполняем лимит пользователя активными записями в edit_saves (без запуска воркера).
    const queued = [];
    for (let i = 0; i < MAX_USER_EDIT_SAVES; i++) {
      queued.push(await acceptedOnly(me.user.id, source.id));
    }

    // Следующий POST того же пользователя получает 429 rate_limited без создания генерации.
    const gensBefore = (await testDb.current.db.select().from(generations).where(eq(generations.userId, me.user.id))).length;
    const blocked = await post(me, edit(source.id, { recipe: RECIPE }));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: "rate_limited" });
    expect(await testDb.current.db.select().from(generations).where(eq(generations.userId, me.user.id))).toHaveLength(gensBefore);

    // Другой пользователь не заблокирован чужой очередью.
    const otherAccepted = await acceptEdit(deps, other.user.id, { resultId: otherSource.id }, { recipe: RECIPE }, { clientId: crypto.randomUUID(), requestHash: crypto.randomUUID() });
    expect(otherAccepted.status).toBe("ok");

    // Убираем одно сохранение из очереди (как будто завершилось) — новый запрос снова принимается.
    await testDb.current.db.delete(editSaves).where(eq(editSaves.generationId, queued[0]!.generationId));
    const again = await acceptEdit(deps, me.user.id, { resultId: source.id }, { recipe: RECIPE }, { clientId: crypto.randomUUID(), requestHash: crypto.randomUUID() });
    expect(again.status).toBe("ok");
  });

  it("F8: при 5 активных сохранениях из 6 два параллельных и повторный POST с одним clientId завершаются 201 + 200 без ложного 429", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());

    // Заполняем MAX_USER_EDIT_SAVES - 1 (5 из 6) активных сохранений без запуска воркера.
    for (let i = 0; i < MAX_USER_EDIT_SAVES - 1; i++) {
      await acceptedOnly(me.user.id, source.id);
    }

    const clientId = crypto.randomUUID();
    const payload = edit(source.id, { recipe: RECIPE }, clientId);

    // Два параллельных POST с одним clientId: первый занимает 6-й слот (201), второй попадает на проверку дубля до лимита и получает 200 (а не 429).
    const [r1, r2] = await Promise.all([post(me, payload), post(me, payload)]);
    const sorted = [r1, r2].sort((a, b) => a.status - b.status);
    expect(sorted.map((r) => r.status)).toEqual([200, 201]);
    const body1 = imageEditResponseSchema.parse(await sorted[0]!.json());
    const body2 = imageEditResponseSchema.parse(await sorted[1]!.json());
    expect(body1.result.id).toBe(body2.result.id);

    // Последовательный повтор при полном лимите (6 из 6) тоже возвращает 200 с тем же результатом.
    const r3 = await post(me, payload);
    expect(r3.status).toBe(200);
    expect(imageEditResponseSchema.parse(await r3.json()).result.id).toBe(body1.result.id);
  });
});
