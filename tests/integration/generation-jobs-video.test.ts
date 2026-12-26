import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { creditOperations, generations, providerTasks, results, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { acceptProviderEvents, failGeneration } from "@server/generation/accept";
import { storeVideo, type StoredVideo } from "@server/files";
import { createGenerationJobs } from "@server/generation/jobs";
import { createFakeProvider } from "@server/providers/fake";
import { ProviderPollError, type GenerationProvider, type ProviderEvent } from "@server/providers/types";
import type { FeedItem } from "@shared/api/feed";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { lostCommitDb } from "../helpers/lost-commit";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// V4: видео в фоновой работе генераций (research.md §6): опрос реже, срок 45 мин с возвратом, поздний приход
// без списания, повтор одного videoUUID, ошибка обработки, подхват после перезапуска. Часы и таймеры — ручные.

const testDb = useTestDatabase();
const START_BALANCE = 10_000;
const MINUTE = 60_000;
const TIMEOUT_MS = 45 * MINUTE;
const LATE_WATCH_MS = 24 * 60 * MINUTE;
const PUBLIC = "https://creator.example.com";
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  // Незаконченные и поздние генерации прошлого теста не должны попадать в опрос следующего.
  await testDb.current.db
    .update(generations)
    .set({ status: "failed", lateWatchUntil: null })
    .where(inArray(generations.status, ["queued", "submitting", "running", "failed", "partial"]));
});

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const timers = createManualTimers(clock);
  const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
  /** Моменты обычного опроса (без verifyUnknown) и какие задачи в нём были. */
  const polls: { at: number; taskIds: string[] }[] = [];
  const provider: GenerationProvider = {
    ...fake,
    submit: (task) => fake.submit(task),
    poll: async (taskIds, options) => {
      if (!options?.verifyUnknown) polls.push({ at: clock.ms(), taskIds });
      return fake.poll(taskIds, options);
    },
    uploadMedia: (dataUri) => fake.uploadMedia(dataUri),
  };
  const config = testConfig({ videoGenerationTimeoutMs: TIMEOUT_MS, videoLateWatchMs: LATE_WATCH_MS, publicBaseUrl: PUBLIC });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: START_BALANCE });
  const events: AppEvent[] = [];
  deps.bus.subscribe(session.user.id, (event) => events.push(event));

  const newJobs = () => {
    const jobs = createGenerationJobs({ ...deps, provider, timers });
    stops.push(() => jobs.stop());
    return jobs;
  };
  const jobs = newJobs();

  async function launch(patch: Parameters<typeof videoLaunchBody>[0] = {}) {
    const body = videoLaunchBody(patch);
    const response = await app.request("/api/generations", jsonRequest(session.headers, body));
    expect(response.status).toBe(201);
    const json = await response.json();
    return { id: json.generation.id as string, body, price: body.expectedPrice };
  }
  async function step(instance = jobs) {
    const ms = timers.fireNext();
    await instance.idle();
    return ms;
  }
  /** Шагать таймерами, пока условие не выполнится (не больше `limit` шагов). */
  async function stepUntil(done: () => Promise<boolean>, instance = jobs, limit = 40) {
    for (let i = 0; i < limit && !(await done()); i++) await step(instance);
    expect(await done()).toBe(true);
  }
  const generation = async (id: string) => (await db.select().from(generations).where(eq(generations.id, id)))[0]!;
  const variants = async (id: string) =>
    db.select().from(results).where(eq(results.generationId, id)).orderBy(results.variantIndex);
  const operations = async (id: string, kind: "charge" | "refund") =>
    db
      .select()
      .from(creditOperations)
      .where(and(eq(creditOperations.generationId, id), eq(creditOperations.kind, kind)));
  const balance = async () =>
    (await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id)))[0]!.balance;
  const fileOf = (key: string | null) => (key ? path.join(config.files.dir, key) : "");
  /** Видео, каким его отдаёт подделка после готовности. */
  const readyEvents = async (id: string) => fake.poll([(await generation(id)).providerTaskId]);
  return { db, deps, config, clock, timers, fake, polls, session, app, jobs, newJobs, launch, step, stepUntil, generation, variants, operations, balance, events, fileOf, readyEvents };
}

const resultEvents = (events: AppEvent[]) => events.flatMap((e) => (e.type === "result" ? [e.data as FeedItem] : []));
const keyOfUrl = (url: string | null) => (url ? decodeURIComponent(new URL(url, "http://x").pathname.replace(/^\/files\//, "")) : null);

describe("видео готово", () => {
  it("результат ready со всеми ключами и сведениями из файла; событие result — после сохранения всех файлов", async () => {
    const t = await setup();
    const { id, price } = await t.launch({ duration: 5 });
    // Событие result с готовым видео: в момент публикации все файлы уже на диске.
    const filesAtPublish: boolean[] = [];
    t.deps.bus.subscribe((await t.generation(id)).userId, (event) => {
      if (event.type !== "result" || event.data.status !== "ready" || event.data.kind !== "video") return;
      const item = event.data;
      for (const url of [item.videoUrl, item.clipUrl, item.previewUrl, item.thumbUrl]) {
        filesAtPublish.push(url !== null && existsSync(t.fileOf(keyOfUrl(url))));
      }
    });

    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("running");
    await t.stepUntil(async () => (await t.generation(id)).status === "completed");

    const [variant] = await t.variants(id);
    expect(variant).toMatchObject({ kind: "video", status: "ready", width: 320, height: 180, hasAudio: true, mime: "video/mp4" });
    expect(variant!.durationMs).toBeGreaterThan(1500);
    expect(variant!.durationMs).toBeLessThan(2500);
    for (const key of [variant!.originalKey, variant!.previewKey, variant!.thumbKey, variant!.clipKey, variant!.lastFrameKey]) {
      expect(key).not.toBeNull();
      expect(existsSync(t.fileOf(key))).toBe(true);
    }
    expect(variant!.providerImageUuid).not.toBeNull();

    expect(filesAtPublish).toEqual([true, true, true, true]);
    const ready = resultEvents(t.events).filter((item) => item.status === "ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ kind: "video", hasAudio: true, lastFrameReady: true, width: 320, height: 180 });

    expect(await t.operations(id, "charge")).toHaveLength(1);
    expect(await t.operations(id, "refund")).toHaveLength(0);
    expect(await t.balance()).toBe(START_BALANCE - price);
    expect(t.events.some((e) => e.type === "generation" && e.data.status === "completed")).toBe(true);
  });

  it("задача видео собрана из генерации: размер, длительность, кадр — через references", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2, duration: 6 });
    t.jobs.kick();
    await t.jobs.idle();
    expect(t.fake.submitted).toHaveLength(1);
    const row = await t.generation(id);
    expect(t.fake.submitted[0]).toMatchObject({
      kind: "video",
      taskId: row.providerTaskId,
      modelId: "minimax-h3",
      duration: 6,
      size: { resolution: "480p" },
      count: 2,
      frames: [],
      references: [],
    });
    expect(t.fake.submitted[0]).not.toHaveProperty("sound");
  });
});

describe("опрос видео", () => {
  it("раз в 5 с первую минуту, дальше раз в 15 с", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] шторм" });
    t.jobs.kick();
    await t.jobs.idle();
    const row = await t.generation(id);
    const submittedAt = row.submittedAt!.getTime();
    for (let i = 0; i < 18; i++) await t.step();

    const times = t.polls.filter((p) => p.taskIds.includes(row.providerTaskId)).map((p) => p.at);
    const gaps = times.map((at, i) => at - (i === 0 ? submittedAt : times[i - 1]!));
    expect(gaps.slice(0, 12)).toEqual(Array(12).fill(5000));
    expect(gaps.slice(12).length).toBeGreaterThan(3);
    expect(new Set(gaps.slice(12))).toEqual(new Set([15000]));
  });
});

describe("видео и картинки рядом", () => {
  it("пока видео скачивается и перекодируется, опрос идёт дальше и картинка готова без ожидания видео", async () => {
    const t = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let videoStarted = false;
    const jobs = createGenerationJobs({
      ...t.deps,
      provider: t.fake,
      timers: t.timers,
      storeVideo: async (...args) => {
        videoStarted = true;
        await held;
        return storeVideo(...args);
      },
    });
    stops.push(async () => {
      release();
      await jobs.stop();
    });
    const video = await t.launch({ duration: 5 });
    // Картинка готова у провайдера через 10 с — позже, чем видео начнёт обрабатываться.
    const imageResponse = await t.app.request(
      "/api/generations",
      jsonRequest(t.session.headers, launchBody({ count: 1, prompt: "[fake:slow] яблоко" })),
    );
    expect(imageResponse.status).toBe(201);
    const image = ((await imageResponse.json()) as { generation: { id: string } }).generation.id;

    jobs.kick();
    // Без idle(): обработка видео держится, и idle ждал бы её. Таймеры — по одному, с паузой на запись в базу.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    await settle();
    for (let i = 0; i < 30 && (await t.generation(image)).status !== "completed"; i++) {
      if (t.timers.fireNext() === null) await settle();
      await settle();
    }
    expect(videoStarted).toBe(true);
    expect((await t.generation(image)).status).toBe("completed");
    expect((await t.variants(video.id))[0]).toMatchObject({ status: "pending" });

    release();
    await jobs.idle();
    await t.stepUntil(async () => (await t.generation(video.id)).status === "completed", jobs);
  });
});

describe("срок 45 минут", () => {
  it("failed: timeout, возврат за каждый вариант, late_watch_until; поздних опрашивают раз в минуту", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] шторм", count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.step();

    t.clock.advance(TIMEOUT_MS);
    await t.step();
    const row = await t.generation(id);
    expect(row).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(row.lateWatchUntil!.getTime()).toBeGreaterThanOrEqual(t.clock.ms() - 15_000 + LATE_WATCH_MS);
    expect(row.lateWatchUntil!.getTime()).toBeLessThanOrEqual(t.clock.ms() + LATE_WATCH_MS);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([
      ["failed", "timeout"],
      ["failed", "timeout"],
    ]);
    expect(await t.operations(id, "refund")).toHaveLength(2);
    expect(await t.balance()).toBe(START_BALANCE);

    // Наблюдение продолжается: раз в минуту.
    const before = t.polls.length;
    expect(await t.step()).toBe(MINUTE);
    expect(await t.step()).toBe(MINUTE);
    expect(t.polls.length).toBe(before + 2);
    expect(t.polls.at(-1)!.taskIds).toContain(row.providerTaskId);
  });

  it("поздний приход до окна: ready без списания, возврат остался, статус пересчитан, событие result", async () => {
    const t = await setup();
    const { id, price } = await t.launch({ prompt: "[fake:late] ураган" });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(TIMEOUT_MS);
    await t.step();
    expect((await t.generation(id)).status).toBe("failed");
    expect(await t.balance()).toBe(START_BALANCE);
    const afterRefund = t.events.length;
    const failedEvents = resultEvents(t.events).filter((item) => item.status === "failed");
    expect(failedEvents).toHaveLength(1);

    // Подделка отдаёт видео через 46 минут после принятия.
    await t.stepUntil(async () => (await t.generation(id)).status === "completed", t.jobs, 5);
    const [variant] = await t.variants(id);
    expect(variant).toMatchObject({ status: "ready", failureCode: null, kind: "video" });
    expect(variant!.clipKey).not.toBeNull();
    const row = await t.generation(id);
    expect(row).toMatchObject({ status: "completed", errorCode: null });

    expect(await t.operations(id, "charge")).toHaveLength(1);
    expect(await t.operations(id, "refund")).toHaveLength(1);
    expect(await t.balance()).toBe(START_BALANCE);
    expect(price).toBeGreaterThan(0);

    const late = resultEvents(t.events).filter((item) => item.status === "ready");
    expect(late).toEqual([expect.objectContaining({ id: variant!.id, kind: "video", lastFrameReady: true })]);
    const statuses = t.events.flatMap((e) => (e.type === "generation" ? [e.data.status] : []));
    expect(statuses).toEqual(["failed", "completed"]);
    expect(t.events.slice(afterRefund).some((e) => e.type === "balance")).toBe(false);

    // Готовое больше не опрашивается.
    for (let i = 0; i < 3; i++) await t.step();
    expect(t.timers.pending()).toEqual([]);
  });

  it("из двух вариантов поздно пришёл один: partial, второй остаётся failed с возвратом", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] гроза", count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(TIMEOUT_MS);
    await t.step();
    expect((await t.generation(id)).status).toBe("failed");

    const taskId = (await t.generation(id)).providerTaskId;
    const late: ProviderEvent = { kind: "video", taskId, videoId: crypto.randomUUID(), url: tinyVideoUrl(), costUsd: 0.23 };
    await acceptProviderEvents(t.deps, [late]);
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready", "failed"]);
    expect((await t.generation(id)).status).toBe("partial");
    expect(await t.operations(id, "refund")).toHaveLength(2);

    // Повтор того же видео второй вариант не занимает.
    await acceptProviderEvents(t.deps, [late]);
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready", "failed"]);
  });

  it("удалённая упавшая карточка не возвращается, когда видео приходит поздно", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] метель" });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(TIMEOUT_MS);
    await t.step();
    const [failed] = await t.variants(id);
    expect((await t.app.request(`/api/results/${failed!.id}`, { method: "DELETE", headers: t.session.headers })).status).toBe(200);
    const before = resultEvents(t.events).length;

    const taskId = (await t.generation(id)).providerTaskId;
    await acceptProviderEvents(t.deps, [{ kind: "video", taskId, videoId: crypto.randomUUID(), url: tinyVideoUrl(), costUsd: 0.23 }]);
    expect((await t.variants(id)).map((v) => [v.status, v.deletedAt !== null])).toEqual([["failed", true]]);
    expect(resultEvents(t.events).length).toBe(before);
  });

  it("срок видео в очереди: позднего ждут, только если отправка успела начаться (решение под блокировкой)", async () => {
    const t = await setup();
    const { id: queued } = await t.launch({ prompt: "[fake:hang] штиль" });
    const { id: claimed } = await t.launch({ prompt: "[fake:hang] бриз" });
    // Другой проход успел захватить вторую, пока срок решал по устаревшему «queued».
    await t.db.update(generations).set({ status: "submitting" }).where(eq(generations.id, claimed));
    const until = new Date(t.clock.ms() + LATE_WATCH_MS);
    await failGeneration(t.deps, queued, "timeout", "generation deadline exceeded", { lateWatchUntil: until });
    await failGeneration(t.deps, claimed, "timeout", "generation deadline exceeded", { lateWatchUntil: until });
    expect((await t.generation(queued)).lateWatchUntil).toBeNull();
    expect((await t.generation(claimed)).lateWatchUntil).toEqual(until);
  });

  it("сбой закрытия одной просроченной генерации не мешает закрыть остальные", async () => {
    const t = await setup();
    const { id: broken } = await t.launch({ prompt: "[fake:hang] шквал" });
    const { id: other } = await t.launch({ prompt: "[fake:hang] зыбь" });
    t.jobs.kick();
    await t.jobs.idle();
    // Закрытие первой падает (например, возврат не записался), вторая должна закрыться в этом же проходе.
    const original = t.deps.db.transaction.bind(t.deps.db);
    let calls = 0;
    const spy = vi.spyOn(t.deps.db, "transaction").mockImplementation(((...args: Parameters<typeof original>) => {
      if (calls++ === 0) return Promise.reject(new Error("refund failed"));
      return original(...args);
    }) as typeof original);
    t.clock.advance(TIMEOUT_MS);
    await t.step().catch(() => {});
    spy.mockRestore();
    const statuses = [(await t.generation(broken)).status, (await t.generation(other)).status];
    expect(statuses.filter((status) => status === "failed")).toHaveLength(1);
  });

  it("после окна позднего прихода: опроса нет, пришедшее видео ничего не меняет", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] туман" });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(TIMEOUT_MS);
    await t.step();
    expect((await t.generation(id)).status).toBe("failed");

    t.clock.advance(LATE_WATCH_MS + MINUTE);
    await t.step();
    const pollsAfterWindow = t.polls.length;
    expect(t.timers.pending()).toEqual([]);

    const taskId = (await t.generation(id)).providerTaskId;
    await acceptProviderEvents(t.deps, [{ kind: "video", taskId, videoId: crypto.randomUUID(), url: tinyVideoUrl(), costUsd: 0.23 }]);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([["failed", "timeout"]]);
    expect((await t.generation(id)).status).toBe("failed");
    expect(t.polls.length).toBe(pollsAfterWindow);
  });

  it("отказ провайдера (не по сроку) назад не переходит, даже если видео пришло потом", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:error] прилив" });
    t.jobs.kick();
    await t.jobs.idle();
    await t.stepUntil(async () => (await t.generation(id)).status === "failed");
    expect((await t.generation(id)).lateWatchUntil).toBeNull();
    const taskId = (await t.generation(id)).providerTaskId;
    await acceptProviderEvents(t.deps, [{ kind: "video", taskId, videoId: crypto.randomUUID(), url: tinyVideoUrl(), costUsd: 0.23 }]);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([["failed", "provider_unavailable"]]);
    expect(await t.operations(id, "refund")).toHaveLength(1);
    expect(await t.balance()).toBe(START_BALANCE);
  });
});

describe("повторы и ошибки", () => {
  it("один videoUUID через параллельный опрос и приём одновременно → один результат", async () => {
    const t = await setup();
    const { id } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(2000);
    const events = await t.readyEvents(id);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("video");

    await Promise.all([acceptProviderEvents(t.deps, events), acceptProviderEvents(t.deps, events), t.step()]);
    await t.jobs.idle();

    const rows = await t.variants(id);
    expect(rows.map((v) => v.status)).toEqual(["ready"]);
    expect((await t.generation(id)).status).toBe("completed");
    expect(resultEvents(t.events).filter((item) => item.status === "ready")).toHaveLength(1);
    expect(existsSync(t.fileOf(rows[0]!.originalKey))).toBe(true);
  });

  it("два разных видео одной генерации одновременно — каждое в свой вариант, файлы не путаются", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(2000);
    const events = await t.readyEvents(id);
    expect(events).toHaveLength(2);
    await Promise.all([acceptProviderEvents(t.deps, [events[1]!]), acceptProviderEvents(t.deps, events), acceptProviderEvents(t.deps, [events[0]!])]);
    const rows = await t.variants(id);
    expect(rows.map((v) => v.status)).toEqual(["ready", "ready"]);
    expect(new Set(rows.map((v) => v.providerImageUuid)).size).toBe(2);
    expect(new Set(rows.map((v) => v.originalKey)).size).toBe(2);
    for (const row of rows) expect(existsSync(t.fileOf(row.originalKey))).toBe(true);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("две копии сервера разом принимают видео в один вариант: у каждой попытки свои файлы, проигравшая убирает только свои", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(2000);
    const events = await t.readyEvents(id);
    // Вторая копия — отдельный экземпляр модуля со своей очередью приёма, как у второго процесса при выкладке.
    vi.resetModules();
    const otherCopy = await import("@server/generation/accept");
    const attempts: StoredVideo[] = [];
    let bothStored!: () => void;
    const stored = new Promise<void>((resolve) => (bothStored = resolve));
    const storeAlongside: typeof storeVideo = async (...args) => {
      const files = await storeVideo(...args);
      if (attempts.push(files) === 2) bothStored();
      await stored;
      return files;
    };
    await Promise.all([
      acceptProviderEvents({ ...t.deps, storeVideo: storeAlongside }, [events[0]!]),
      otherCopy.acceptProviderEvents({ ...t.deps, storeVideo: storeAlongside }, [events[1]!]),
    ]);

    const [first] = await t.variants(id);
    expect(first!.status).toBe("ready");
    const winner = attempts.find((files) => files.originalKey === first!.originalKey)!;
    const loser = attempts.find((files) => files !== winner)!;
    const keysOf = (files: StoredVideo) => [files.originalKey, files.clipKey, files.lastFrameKey, files.previewKey, files.middleKey, files.thumbKey];
    expect(keysOf(loser).filter((key) => keysOf(winner).includes(key))).toEqual([]);
    for (const key of keysOf(winner)) expect(existsSync(t.fileOf(key))).toBe(true);
    for (const key of keysOf(loser)) expect(existsSync(t.fileOf(key))).toBe(false);
  });

  it("видео записалось, а ответ на COMMIT потерялся — файлы записанного варианта остаются", async () => {
    const t = await setup();
    const { id } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(2000);
    const events = await t.readyEvents(id);
    const lost = lostCommitDb(t.db);
    // Ответ теряется у записи варианта: она идёт сразу после сохранения файлов.
    const storeThenLose: typeof storeVideo = async (...args) => {
      const files = await storeVideo(...args);
      lost.loseNext();
      return files;
    };
    await acceptProviderEvents({ ...t.deps, db: lost.db, storeVideo: storeThenLose }, events).catch(() => undefined);
    const [variant] = await t.variants(id);
    expect(variant!.status).toBe("ready");
    for (const key of [variant!.originalKey, variant!.previewKey, variant!.thumbKey, variant!.clipKey, variant!.lastFrameKey]) {
      expect(existsSync(t.fileOf(key))).toBe(true);
    }
  });

  it("ошибка обработки видео → вариант failed, возврат; повтор того же события второй возврат не делает", async () => {
    const t = await setup();
    const { id, price } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    const taskId = (await t.generation(id)).providerTaskId;
    const broken: ProviderEvent = {
      kind: "video",
      taskId,
      videoId: crypto.randomUUID(),
      url: `data:video/mp4;base64,${Buffer.from("это не видео").toString("base64")}`,
      costUsd: 0.23,
    };
    const { failedTasks } = await acceptProviderEvents(t.deps, [broken]);
    expect(failedTasks).toEqual([]);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([["failed", "unknown"]]);
    expect((await t.generation(id)).status).toBe("failed");
    expect(await t.operations(id, "refund")).toHaveLength(1);
    expect(await t.balance()).toBe(START_BALANCE);
    expect(price).toBeGreaterThan(0);

    await acceptProviderEvents(t.deps, [broken]);
    expect(await t.operations(id, "refund")).toHaveLength(1);
  });

  it("Audit10 F9: битое позднее видео в окне lateWatchUntil не затирает failureCode='timeout', и следующее корректное позднее видео принимается", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "[fake:hang] шторм" });
    t.jobs.kick();
    await t.jobs.idle();

    t.clock.advance(TIMEOUT_MS);
    await t.step();
    const timedOut = await t.generation(id);
    expect(timedOut).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(timedOut.lateWatchUntil).not.toBeNull();
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([["failed", "timeout"]]);

    const brokenLate: ProviderEvent = {
      kind: "video",
      taskId: timedOut.providerTaskId,
      videoId: crypto.randomUUID(),
      url: `data:video/mp4;base64,${Buffer.from("битое позднее видео").toString("base64")}`,
      costUsd: 0.23,
    };
    const storeSpy = vi.fn(storeVideo);
    const { failedTasks } = await acceptProviderEvents({ ...t.deps, storeVideo: storeSpy }, [brokenLate]);
    expect(failedTasks).toEqual([]);
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode, v.providerImageUuid])).toEqual([
      ["failed", "timeout", brokenLate.videoId],
    ]);

    // Audit11 F8: повторное событие с тем же битым videoId игнорируется без повторного скачивания
    await acceptProviderEvents({ ...t.deps, storeVideo: storeSpy }, [brokenLate]);
    expect(storeSpy).toHaveBeenCalledTimes(1);
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode, v.providerImageUuid])).toEqual([
      ["failed", "timeout", brokenLate.videoId],
    ]);

    const goodLate: ProviderEvent = {
      kind: "video",
      taskId: timedOut.providerTaskId,
      videoId: crypto.randomUUID(),
      url: tinyVideoUrl(),
      costUsd: 0.23,
    };
    await acceptProviderEvents({ ...t.deps, storeVideo: storeSpy }, [goodLate]);
    expect(storeSpy).toHaveBeenCalledTimes(2);
    expect((await t.generation(id)).status).toBe("completed");
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([["ready", null]]);
  });
});

describe("перезапуск", () => {
  it("recover() подхватывает submitting, running и поздние", async () => {
    const t = await setup();
    // Поздняя: срок вышел, видео придёт через 46 минут после принятия.
    const late = await t.launch({ prompt: "[fake:late] метель" });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(TIMEOUT_MS);
    await t.step();
    expect((await t.generation(late.id)).status).toBe("failed");

    // Идущая: принята провайдером.
    const running = await t.launch({ prompt: "[fake:slow] снег" });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(running.id)).status).toBe("running");

    // Отправка оборвалась: строка submitting, провайдер задачу не знает.
    const submitting = await t.launch({ prompt: "иней" });
    await t.db.update(generations).set({ status: "submitting", submittedAt: t.clock.now() }).where(eq(generations.id, submitting.id));

    // Перезапуск: прежние задания остановлены, таймеры прежнего процесса пропали.
    await t.jobs.stop();
    while (t.timers.pending().length > 0) t.timers.fireNext();
    t.clock.advance(2 * MINUTE);

    const restarted = t.newJobs();
    await restarted.start();
    await restarted.idle();
    const allDone = async () =>
      (await Promise.all([late.id, running.id, submitting.id].map(async (id) => (await t.generation(id)).status))).every(
        (status) => status === "completed",
      );
    await t.stepUntil(allDone, restarted, 20);

    expect(t.fake.submitted.filter((task) => task.prompt === "иней")).toHaveLength(1);
    expect(await t.operations(late.id, "refund")).toHaveLength(1);
    expect(await t.operations(running.id, "refund")).toHaveLength(0);
  });

  it("Audit13 Task4: видео с сохранённым flow:<id>, ушедшее по сроку в submitting, опрашивается в суточном окне lateWatchUntil и принимает поздний результат", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-23T08:00:00Z"));
    const timers = createManualTimers(clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    let ready = false;
    const polledLateIds: string[] = [];
    const provider: GenerationProvider = {
      ...fake,
      taskIds: "theirs",
      uncertainSubmit: "fail",
      submit: async (_task, options) => {
        await options?.onExternalId?.("flow:fl_late_vid_1");
        throw new Error("502 after video flow started");
      },
      poll: async (taskIds, options) => {
        if (!options?.verifyUnknown) polledLateIds.push(...taskIds);
        if (ready && taskIds.includes("flow:fl_late_vid_1")) {
          return [{ kind: "video", taskId: "flow:fl_late_vid_1", videoId: "vid_late_flow_1", url: tinyVideoUrl(), costUsd: null }];
        }
        throw new ProviderPollError("temporary outage", 5_000, false);
      },
      uploadMedia: (dataUri) => fake.uploadMedia(dataUri),
    };
    const config = testConfig({ videoGenerationTimeoutMs: TIMEOUT_MS, videoLateWatchMs: LATE_WATCH_MS, publicBaseUrl: PUBLIC });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: START_BALANCE });
    const jobs = createGenerationJobs({ ...deps, provider, timers });
    stops.push(() => jobs.stop());

    const body = videoLaunchBody({ prompt: "опоздавший ролик flow" });
    const res = await app.request("/api/generations", jsonRequest(session.headers, body));
    expect(res.status).toBe(201);
    const id = (await res.json()).generation.id as string;

    jobs.kick();
    await jobs.idle();

    // Задача осталась в submitting с сохранённым flow:fl_late_vid_1
    const [taskBeforeTimeout] = await db.select().from(providerTasks).where(eq(providerTasks.generationId, id));
    expect(taskBeforeTimeout).toMatchObject({ status: "submitting", externalId: "flow:fl_late_vid_1" });

    // Истекает 45-минутный срок: генерация получает status=failed и lateWatchUntil=+24ч, task остаётся submitting
    clock.advance(TIMEOUT_MS + 1_000);
    timers.fireNext();
    await jobs.idle();

    const [genTimedOut] = await db.select().from(generations).where(eq(generations.id, id));
    expect(genTimedOut).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(genTimedOut!.lateWatchUntil).not.toBeNull();
    const [taskAfterTimeout] = await db.select().from(providerTasks).where(eq(providerTasks.generationId, id));
    expect(taskAfterTimeout).toMatchObject({ status: "submitting", externalId: "flow:fl_late_vid_1" });

    // Связь восстановилась и ролик готов в пределах 24-часового окна
    ready = true;
    for (let i = 0; i < 10; i++) {
      const [g] = await db.select().from(generations).where(eq(generations.id, id));
      if (g?.status === "completed") break;
      timers.fireNext();
      await jobs.idle();
    }

    expect(polledLateIds).toContain("flow:fl_late_vid_1");
    const [genDone] = await db.select().from(generations).where(eq(generations.id, id));
    expect(genDone?.status).toBe("completed");
    const [resDone] = await db.select().from(results).where(eq(results.generationId, id));
    expect(resDone?.status).toBe("ready");
    const [taskDone] = await db.select().from(providerTasks).where(eq(providerTasks.generationId, id));
    expect(taskDone?.status).toBe("completed");
  });
});

let tiny: string | undefined;
const tinyVideoUrl = () =>
  (tiny ??= `data:video/mp4;base64,${readFileSync(new URL("../fixtures/video/tiny.mp4", import.meta.url)).toString("base64")}`);
