import { existsSync, readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId, newProviderTaskId } from "@server/db/ids";
import * as credits from "@server/credits";
import { withTransaction } from "@server/db/client";
import { creditOperations, editSaves, generations, keySets, providerTasks, results, users } from "@server/db/schema";
import { acceptProviderEvents, failGeneration, fetchImage, IMAGE_FILE_ATTEMPTS } from "@server/generation/accept";
import * as generationModule from "@server/generation/index";
import { claimQueued, createGenerationJobs, LOST_TASK_GRACE_MS, LOST_TASK_MISSES, SUBMIT_BATCH_LIMIT, type PollTiming } from "@server/generation/jobs";
import type { KeySetRegistry } from "@server/key-sets/registry";
import { cipherOf, sealMcpToken } from "@server/key-sets/repo";
import { createFakeProvider } from "@server/providers/fake";
import { TransientFetchError } from "@server/providers/patience";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import { MediaUploadError, ProviderPollError, type ImageProvider, type ImageTask } from "@server/providers/types";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody, pricePerImage } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

/** Сборка задачи (чтение референсов): тест может придержать её для одной генерации и считает сборки. */
const build = vi.hoisted(() => ({ calls: [] as string[], hold: null as { id: string; until: Promise<void>; release(): void } | null }));
/** Придержать сборку задачи одной генерации; вернуть, чем её отпустить. */
function holdBuild(id: string): () => void {
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  build.hold = { id, until, release };
  return release;
}
vi.mock("@server/references/index.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@server/references/index.ts")>();
  return {
    ...original,
    dataUrisForGeneration: async (...args: Parameters<typeof original.dataUrisForGeneration>) => {
      build.calls.push(args[1]);
      if (build.hold?.id === args[1]) await build.hold.until;
      return original.dataUrisForGeneration(...args);
    },
  };
});

const testDb = useTestDatabase();
const START_BALANCE = 10_000;
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  build.hold?.release();
  build.hold = null;
  build.calls = [];
  for (const stop of stops.splice(0)) await stop();
  // Незаконченные генерации прошлого теста не должны попадать в опрос следующего.
  await testDb.current.db
    .update(generations)
    .set({ status: "failed", lateWatchUntil: null })
    .where(inArray(generations.status, ["queued", "submitting", "running", "failed", "partial"]));
});

type Fake = ReturnType<typeof createFakeProvider>;

async function setup(options: { timeoutMs?: number; wrap?: (fake: Fake) => ImageProvider; pollTiming?: PollTiming } = {}) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const timers = createManualTimers(clock);
  const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
  const provider = options.wrap?.(fake) ?? fake;
  const config = testConfig({ generationTimeoutMs: options.timeoutMs ?? 60_000 });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: START_BALANCE });
  const newJobs = () => {
    const jobs = createGenerationJobs({ ...deps, provider, timers, ...(options.pollTiming && { pollTiming: options.pollTiming }) });
    stops.push(() => jobs.stop());
    return jobs;
  };
  const jobs = newJobs();

  async function launch(patch: Parameters<typeof launchBody>[0] = {}) {
    const body = launchBody(patch);
    const response = await app.request("/api/generations", jsonRequest(session.headers, body));
    expect(response.status).toBe(201);
    const json = await response.json();
    return { id: json.generation.id as string, body };
  }
  /** Сработать ближайшему таймеру и дождаться всей работы, которую он запустил. */
  async function step(jobsInstance = jobs) {
    const ms = timers.fireNext();
    await jobsInstance.idle();
    return ms;
  }
  const generation = async (id: string) =>
    (await db.select().from(generations).where(eq(generations.id, id)))[0]!;
  const variants = async (id: string) =>
    db.select().from(results).where(eq(results.generationId, id)).orderBy(results.variantIndex);
  const refunds = async (id: string) =>
    db
      .select()
      .from(creditOperations)
      .where(and(eq(creditOperations.generationId, id), eq(creditOperations.kind, "refund")));
  const balance = async () =>
    (await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id)))[0]!.balance;
  const taskOf = async (id: string): Promise<ImageTask> => {
    const row = await generation(id);
    return {
      taskId: row.providerTaskId,
      modelId: row.modelId,
      prompt: row.prompt,
      width: row.params.width,
      height: row.params.height,
      resolution: row.params.resolution,
      quality: row.params.quality,
      count: row.count,
      references: [],
    };
  };

  return { db, deps, config, clock, timers, fake, provider, jobs, newJobs, launch, step, generation, variants, refunds, balance, taskOf };
}

describe("отправка", () => {
  it("задача отправляется ровно один раз, сразу после запуска", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    t.jobs.kick();
    await t.jobs.idle();
    expect(t.fake.submitted).toHaveLength(1);
    const row = await t.generation(id);
    expect(row.status).toBe("running");
    expect(row.submittedAt).not.toBeNull();
    expect(t.fake.submitted[0]).toMatchObject({ taskId: row.providerTaskId, count: 2, width: 1024, height: 1024, quality: "low" });

    await t.step();
    await t.step();
    expect(t.fake.submitted).toHaveLength(1);
  });

  it("retry_later повторяет только не принятую задачу, после паузы провайдера", async () => {
    const t = await setup();
    const deferred = await t.launch({ prompt: "[fake:retry_later] кот" });
    const normal = await t.launch({ prompt: "собака" });
    t.jobs.kick();
    await t.jobs.idle();
    expect(t.fake.submitted).toHaveLength(2);
    expect((await t.generation(deferred.id)).status).toBe("queued");
    expect((await t.generation(normal.id)).status).toBe("running");

    expect(await t.step()).toBe(10);
    expect(t.fake.submitted).toHaveLength(3);
    expect(t.fake.submitted[2]!.taskId).toBe((await t.generation(deferred.id)).providerTaskId);
    expect((await t.generation(deferred.id)).status).toBe("running");
  });

  it("отказ при отправке → failed и полный возврат, опрос не нужен", async () => {
    const t = await setup();
    const { id, body } = await t.launch({ prompt: "[fake:rejected] кот", count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    const row = await t.generation(id);
    expect(row).toMatchObject({ status: "failed", errorCode: "invalid_request" });
    expect(row.completedAt).not.toBeNull();
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["failed", "failed"]);
    expect(await t.refunds(id)).toHaveLength(2);
    expect(await t.balance()).toBe(START_BALANCE);
    expect(pricePerImage(body)).toBeGreaterThan(0);
    expect(t.timers.pending()).toEqual([]);
  });
});

describe("опрос", () => {
  it("одним запросом на все идущие задачи: через 2 с, дальше пауза растёт до 5 с", async () => {
    const polls: string[][] = [];
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        poll: (ids, options) => {
          polls.push([...ids].sort());
          return fake.poll(ids, options);
        },
      }),
    });
    const a = await t.launch({ prompt: "[fake:hang] a" });
    const b = await t.launch({ prompt: "[fake:hang] b" });
    t.jobs.kick();
    await t.jobs.idle();
    const ids = [(await t.generation(a.id)).providerTaskId, (await t.generation(b.id)).providerTaskId].sort();

    const delays = [];
    for (let i = 0; i < 5; i++) delays.push(await t.step());
    expect(delays).toEqual([2000, 3000, 4000, 5000, 5000]);
    expect(polls).toEqual(Array.from({ length: 5 }, () => ids));
  });

  it("свой ритм опроса (подделка в браузерных тестах): каждые 200 мс, без роста паузы", async () => {
    const t = await setup({ pollTiming: { firstMs: 200, stepMs: 0, maxMs: 200, videoFastMs: 200 } });
    await t.launch({ prompt: "[fake:hang] a" });
    t.jobs.kick();
    await t.jobs.idle();
    const delays = [];
    for (let i = 0; i < 4; i++) delays.push(await t.step());
    expect(delays).toEqual([200, 200, 200, 200]);
  });

  it("готовое изображение скачивается и сохраняется: оригинал, превью, миниатюра, thumbhash, цена", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.step();

    const row = await t.generation(id);
    expect(row.status).toBe("completed");
    expect(row.completedAt).not.toBeNull();
    const rows = await t.variants(id);
    for (const variant of rows) {
      expect(variant).toMatchObject({ status: "ready", mime: "image/webp" });
      expect(variant.bytes).toBeGreaterThan(0);
      expect(variant.thumbhash).toBeTruthy();
      expect(variant.readyAt).not.toBeNull();
      for (const key of [variant.originalKey, variant.previewKey, variant.thumbKey]) {
        expect(key).toMatch(new RegExp(`^u/${row.userId}/`));
        expect((await stat(path.join(t.config.files.dir, key!))).size).toBeGreaterThan(0);
      }
    }
    expect(new Set(rows.map((v) => v.providerImageUuid)).size).toBe(2);
    expect(await t.refunds(id)).toHaveLength(0);
    expect(t.timers.pending()).toEqual([]);
  });

  it("«Авто»: задача без размера, карточка «в работе» квадратная, у готовой — настоящий размер картинки", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 1, aspect: "auto" });
    expect((await t.variants(id))[0]).toMatchObject({ status: "pending", width: 1024, height: 1024 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.step();

    const [task] = t.fake.submitted;
    expect(task).toMatchObject({ resolution: "1K" });
    expect((task as ImageTask).width).toBeUndefined();
    // Картинка подделки — 128×128.
    expect((await t.variants(id))[0]).toMatchObject({ status: "ready", width: 128, height: 128 });
  });

  it("одно и то же изображение из опроса и вебхука записывается один раз", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    await Promise.all([acceptProviderEvents(t.deps, events), acceptProviderEvents(t.deps, events)]);
    await t.step();

    const rows = await t.variants(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((v) => v.status)).toEqual(["ready", "ready"]);
    expect(new Set(rows.map((v) => v.providerImageUuid))).toEqual(
      new Set(events.flatMap((e) => (e.kind === "image" ? [e.imageId] : []))),
    );
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("картинки разных задач принимаются параллельно: долгая обработка одной не держит готовые других", async () => {
    const t = await setup();
    const a = await t.launch({ count: 1 });
    const b = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(a.id)).providerTaskId, (await t.generation(b.id)).providerTaskId]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const slowFirst = async (url: string) => {
      if (first) {
        first = false;
        await held;
      }
      return fetchImage(url);
    };
    const accepting = acceptProviderEvents({ ...t.deps, fetchImage: slowFirst }, events);
    // Какая из двух задач задержана, решает очередь; пока она ждёт, другая уже готова.
    const statuses = async () => [(await t.variants(a.id))[0]!.status, (await t.variants(b.id))[0]!.status].sort();
    await expect.poll(statuses, { timeout: 3000 }).toEqual(["pending", "ready"]);
    release();
    await accepting;
    expect(await statuses()).toEqual(["ready", "ready"]);
  });

  it("ссылка результата первые секунды отвечает 503 — файл скачивается повтором в том же приёме, не за счёт попыток", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    let calls = 0;
    const lagging = async (url: string) => {
      if (++calls <= 2) throw new TransientFetchError("скачивание картинки: HTTP 503");
      return fetchImage(url);
    };
    const accepted = await acceptProviderEvents({ ...t.deps, fetchImage: lagging }, events);
    expect(accepted.failedTasks).toEqual([]);
    expect(calls).toBe(3);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("один файл не скачался — остальные варианты задачи принимаются, его принесёт следующий опрос", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    // Два варианта — одна задача. У тестового поставщика они делят адрес картинки: падает первое скачивание, а не адрес.
    let first = true;
    const failFirst = async (url: string) => {
      if (first) {
        first = false;
        throw new Error("скачивание картинки: HTTP 503");
      }
      return fetchImage(url);
    };
    const accepted = await acceptProviderEvents({ ...t.deps, fetchImage: failFirst }, events);
    expect(accepted.failedTasks).toHaveLength(1);
    expect((await t.variants(id)).map((v) => v.status).sort()).toEqual(["pending", "ready"]);

    await acceptProviderEvents(t.deps, events);
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready", "ready"]);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("файл так и не скачался за все попытки — вариант закрыт с возвратом, генерация не ждёт срока", async () => {
    const t = await setup();
    const { id, body } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    // Варианты делят адрес: в каждом проходе падает первое скачивание — первым идёт ещё не принятый файл.
    const deadFirst = () => {
      let first = true;
      return async (url: string) => {
        if (first) {
          first = false;
          throw new Error("скачивание картинки: HTTP 404");
        }
        return fetchImage(url);
      };
    };
    for (let attempt = 1; attempt < IMAGE_FILE_ATTEMPTS; attempt++) {
      expect((await acceptProviderEvents({ ...t.deps, fetchImage: deadFirst() }, events)).failedTasks).toHaveLength(1);
    }
    expect((await t.generation(id)).status).toBe("running");

    expect((await acceptProviderEvents({ ...t.deps, fetchImage: deadFirst() }, events)).failedTasks).toEqual([]);
    expect((await t.variants(id)).map((v) => v.status).sort()).toEqual(["failed", "ready"]);
    expect((await t.generation(id)).status).toBe("partial");
    expect(await t.balance()).toBe(START_BALANCE - pricePerImage(body));
    // Позже файл тот же: уже закрытый вариант не трогается.
    await acceptProviderEvents(t.deps, events);
    expect((await t.variants(id)).map((v) => v.status).sort()).toEqual(["failed", "ready"]);
  });

  it("сбой после метки потерянного файла не оставляет вариант «в работе»: метка и закрытие — одно целое", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    const deadFirst = () => {
      let first = true;
      return async (url: string) => {
        if (first) {
          first = false;
          throw new Error("скачивание картинки: HTTP 404");
        }
        return fetchImage(url);
      };
    };
    for (let attempt = 1; attempt < IMAGE_FILE_ATTEMPTS; attempt++) await acceptProviderEvents({ ...t.deps, fetchImage: deadFirst() }, events);
    // Последняя попытка: первая транзакция проходит, любая следующая в этом проходе падает.
    const original = t.deps.db.transaction.bind(t.deps.db);
    let calls = 0;
    const spy = vi.spyOn(t.deps.db, "transaction").mockImplementation(((...args: Parameters<typeof original>) => {
      if (calls++ === 0) return original(...args);
      return Promise.reject(new Error("сбой базы"));
    }) as typeof original);
    await acceptProviderEvents({ ...t.deps, fetchImage: deadFirst() }, events).catch(() => {});
    spy.mockRestore();
    for (let attempt = 0; attempt < IMAGE_FILE_ATTEMPTS; attempt++) await acceptProviderEvents({ ...t.deps, fetchImage: deadFirst() }, events);
    expect((await t.variants(id)).map((v) => v.status).sort()).toEqual(["failed", "ready"]);
  });

  it("запись готовой картинки сорвалась — файлов этой попытки не остаётся; следующий опрос её принимает", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    const userDir = path.resolve(t.config.files.dir, "u", (await t.generation(id)).userId);
    const filesOf = () =>
      existsSync(userDir)
        ? readdirSync(userDir, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => path.relative(t.config.files.dir, path.join(entry.parentPath, entry.name)))
            .sort()
        : [];
    await t.db.execute(
      sql.raw(`create function refuse_ready_image() returns trigger language plpgsql as $$ begin
        if new.generation_id = '${id}' and new.status = 'ready' then raise exception 'отказ базы'; end if;
        return new; end $$`),
    );
    await t.db.execute(sql`create trigger refuse_ready_image before update on results for each row execute function refuse_ready_image()`);
    try {
      // Сбой записи задачи — в её списке сбоев: следующий опрос примет её снова.
      expect((await acceptProviderEvents(t.deps, events)).failedTasks).toHaveLength(1);
    } finally {
      await t.db.execute(sql`drop trigger refuse_ready_image on results`);
      await t.db.execute(sql`drop function refuse_ready_image()`);
    }
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["pending"]);
    expect(filesOf()).toEqual([]);

    await acceptProviderEvents(t.deps, events);
    const [variant] = await t.variants(id);
    expect(variant!.status).toBe("ready");
    expect(filesOf()).toEqual([variant!.originalKey!, variant!.previewKey!, variant!.middleKey!, variant!.thumbKey!].sort());
  });

  it("сбой своей записи не тратит попытки файла: картинка ждёт, пока запись не пройдёт, а не закрывается с возвратом", async () => {
    const t = await setup();
    const { id } = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    t.clock.advance(1000);
    const events = await t.fake.poll([(await t.generation(id)).providerTaskId]);
    await t.db.execute(
      sql.raw(`create function refuse_ready_image() returns trigger language plpgsql as $$ begin
        if new.generation_id = '${id}' and new.status = 'ready' then raise exception 'отказ базы'; end if;
        return new; end $$`),
    );
    await t.db.execute(sql`create trigger refuse_ready_image before update on results for each row execute function refuse_ready_image()`);
    try {
      for (let attempt = 0; attempt <= IMAGE_FILE_ATTEMPTS; attempt++) {
        expect((await acceptProviderEvents(t.deps, events)).failedTasks).toHaveLength(1);
      }
    } finally {
      await t.db.execute(sql`drop trigger refuse_ready_image on results`);
      await t.db.execute(sql`drop function refuse_ready_image()`);
    }
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["pending"]);
    expect((await t.generation(id)).status).toBe("running");

    await acceptProviderEvents(t.deps, events);
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready"]);
    expect(await t.refunds(id)).toEqual([]);
  });

  it("частичный результат → partial и возврат за каждый недостающий вариант", async () => {
    const t = await setup();
    const { id, body } = await t.launch({ prompt: "[fake:partial] кот", count: 4 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.step();

    const row = await t.generation(id);
    expect(row.status).toBe("partial");
    const rows = await t.variants(id);
    expect(rows.filter((v) => v.status === "ready")).toHaveLength(2);
    const failed = rows.filter((v) => v.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed.every((v) => v.failureCode === "unknown")).toBe(true);
    const ops = await t.refunds(id);
    expect(ops.map((op) => op.variantIndex).sort()).toEqual(failed.map((v) => v.variantIndex).sort());
    expect(ops.every((op) => op.amount === pricePerImage(body))).toBe(true);
    expect(await t.balance()).toBe(START_BALANCE - 2 * pricePerImage(body));
  });

  it.each([
    ["error", "provider_unavailable"],
    ["content_rejected", "content_rejected"],
  ])("ни одного варианта (%s) → failed и полный возврат", async (scenario, code) => {
    const t = await setup();
    const { id } = await t.launch({ prompt: `[fake:${scenario}] кот`, count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.step();

    const row = await t.generation(id);
    expect(row).toMatchObject({ status: "failed", errorCode: code });
    expect(row.errorMessage).toBeTruthy();
    expect((await t.variants(id)).every((v) => v.status === "failed" && v.failureCode === code)).toBe(true);
    expect(await t.refunds(id)).toHaveLength(2);
    expect(await t.balance()).toBe(START_BALANCE);
  });
});

describe("сроки", () => {
  it("срок GENERATION_TIMEOUT_MS → недополученные варианты failed: timeout с возвратом", async () => {
    const t = await setup({ timeoutMs: 10_000 });
    const started = t.clock.ms();
    const { id } = await t.launch({ prompt: "[fake:hang] кот", count: 2 });
    t.jobs.kick();
    await t.jobs.idle();

    while ((await t.generation(id)).status === "running") {
      expect(await t.step()).not.toBeNull();
      expect(t.clock.ms() - started).toBeLessThan(10_000 + 5_001);
    }
    expect(t.clock.ms() - started).toBeGreaterThanOrEqual(10_000);
    expect(await t.generation(id)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect((await t.variants(id)).every((v) => v.failureCode === "timeout")).toBe(true);
    expect(await t.refunds(id)).toHaveLength(2);
    expect(await t.balance()).toBe(START_BALANCE);
    expect(t.timers.pending()).toEqual([]);
  });

  it("поставщик просит повторить опрос через 2 часа: срок и возврат не откладываются", async () => {
    const t = await setup({
      timeoutMs: 10_000,
      wrap: (fake) => ({
        ...fake,
        poll: async () => {
          throw new ProviderPollError("429", 2 * 60 * 60_000);
        },
      }),
    });
    const started = t.clock.ms();
    const { id } = await t.launch({ prompt: "[fake:hang] кот", count: 1 });
    t.jobs.kick();
    await t.jobs.idle();

    while ((await t.generation(id)).status === "running") {
      expect(await t.step()).not.toBeNull();
      expect(t.clock.ms() - started).toBeLessThan(10_000 + 5_001);
    }
    expect(await t.generation(id)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(await t.refunds(id)).toHaveLength(1);
  });

  it("поставщик просит повторить отправку через 2 часа: генерация в очереди закрывается по сроку, раньше паузы не уходит", async () => {
    const t = await setup({
      timeoutMs: 10_000,
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          await fake.submit(task);
          return { kind: "retry_later", afterMs: 2 * 60 * 60_000 };
        },
      }),
    });
    const started = t.clock.ms();
    const { id } = await t.launch({ prompt: "кот", count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("queued");

    while ((await t.generation(id)).status === "queued") {
      expect(await t.step()).not.toBeNull();
      expect(t.clock.ms() - started).toBeLessThan(10_000 + 5_001);
    }
    expect(await t.generation(id)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(await t.refunds(id)).toHaveLength(1);
    expect(t.fake.submitted).toHaveLength(1);
  });
});

describe("захват после срока", () => {
  it("срок вышел, пока задача готовилась: генерацию не захватывает", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "кот", count: 1 });
    await t.db.update(generations).set({ deadlineAt: new Date(t.clock.ms()) }).where(eq(generations.id, id));
    expect(await claimQueued(t.deps, id)).toBe(false);
    expect((await t.generation(id)).status).toBe("queued");
    expect(t.fake.submitted).toHaveLength(0);
  });

  it("срок вышел, пока задача собиралась: генерация закрыта по сроку сразу, кредиты возвращены", async () => {
    const t = await setup();
    const { id } = await t.launch({ prompt: "кот", count: 1 });
    const release = holdBuild(id);
    t.jobs.kick();
    await vi.waitFor(() => expect(build.calls).toContain(id));
    t.clock.advance(61_000);
    release();
    await t.jobs.idle();
    expect(await t.generation(id)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(await t.refunds(id)).toHaveLength(1);
    expect(t.fake.submitted).toHaveLength(0);
  });
});

describe("сборка задачи", () => {
  it("задача ещё собирается: следующий толчок не собирает её второй раз", async () => {
    const t = await setup();
    const slow = await t.launch({ prompt: "кот", count: 1 });
    const release = holdBuild(slow.id);
    t.jobs.kick();
    await vi.waitFor(() => expect(build.calls).toContain(slow.id));
    // Второй проход очереди: вторая генерация собирается в том же проходе, что и решение о первой.
    const other = await t.launch({ prompt: "собака", count: 1 });
    t.jobs.kick();
    await vi.waitFor(() => expect(build.calls).toContain(other.id));
    expect(build.calls.filter((id) => id === slow.id)).toHaveLength(1);
    release();
    await t.jobs.idle();
    expect(build.calls.filter((id) => id === slow.id)).toHaveLength(1);
    expect((await t.generation(slow.id)).status).toBe("running");
    expect(t.fake.submitted).toHaveLength(2);
  });
});

describe("сбои и перезапуск", () => {
  it("база недоступна при первом восстановлении: очередь не застревает, позже отправляется и заканчивается", async () => {
    const t = await setup({ timeoutMs: 300_000 });
    const { id } = await t.launch();
    // Пока база лежит, любое обращение копии к ней падает, как при обрыве соединения пула.
    let down = true;
    const db = new Proxy(t.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return down
          ? () => {
              throw new Error("Connection terminated unexpectedly");
            }
          : value.bind(target);
      },
    });
    const jobs = createGenerationJobs({ ...t.deps, db, provider: t.provider, timers: t.timers });
    stops.push(() => jobs.stop());
    await jobs.start();
    await jobs.idle();
    down = false;
    expect((await t.generation(id)).status).toBe("queued");
    expect(t.timers.pending().length).toBeGreaterThan(0);

    while (t.timers.pending().length > 0) await t.step(jobs);
    expect(t.fake.submitted).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("после перезапуска: submitting проверяется опросом; повторная отправка — только при unknown_task; running опрашивается дальше", async () => {
    const t = await setup();
    const lost = await t.launch({ prompt: "потерянная" });
    const accepted = await t.launch({ prompt: "принятая" });
    const running = await t.launch({ prompt: "идущая" });
    // Прежний процесс успел отправить две задачи и упал: одна осталась submitting, другая — running.
    await t.fake.submit(await t.taskOf(accepted.id));
    await t.fake.submit(await t.taskOf(running.id));
    await t.db.update(generations).set({ status: "submitting" }).where(inArray(generations.id, [lost.id, accepted.id]));
    await t.db.update(generations).set({ status: "running" }).where(eq(generations.id, running.id));
    for (const [gen, status] of [[lost, "submitting"], [accepted, "submitting"], [running, "running"]] as const) {
      const g = await t.generation(gen.id);
      await t.db.insert(providerTasks).values({
        id: newId(),
        generationId: g.id,
        provider: g.provider,
        attempt: 1,
        variantIndex: null,
        idempotencyKey: g.providerTaskId,
        externalId: g.providerTaskId,
        status,
        keySetId: g.keySetId,
      });
    }

    const restarted = t.newJobs();
    await restarted.start();
    await restarted.idle();

    const sent = t.fake.submitted.map((task) => task.taskId);
    const lostTask = (await t.generation(lost.id)).providerTaskId;
    const acceptedTask = (await t.generation(accepted.id)).providerTaskId;
    expect(sent.filter((taskId) => taskId === lostTask)).toHaveLength(1);
    expect(sent.filter((taskId) => taskId === acceptedTask)).toHaveLength(1);
    expect(sent).toHaveLength(3);

    while (t.timers.pending().length > 0) await t.step(restarted);
    for (const g of [lost, accepted, running]) expect((await t.generation(g.id)).status).toBe("completed");
  });

  it("сетевой сбой при отправке, когда провайдер задачу принял: второй отправки нет", async () => {
    let attempts = 0;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attempts++;
          await fake.submit(task);
          throw new Error("ECONNRESET");
        },
      }),
    });
    const { id } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("submitting");

    while (t.timers.pending().length > 0) await t.step();
    expect(attempts).toBe(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("сетевой сбой при отправке, когда провайдер задачу не получил: одна повторная отправка после проверки", async () => {
    let attempts = 0;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attempts++;
          if (attempts === 1) throw new Error("ECONNREFUSED");
          return fake.submit(task);
        },
      }),
    });
    const { id } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("submitting");

    while (t.timers.pending().length > 0) await t.step();
    expect(attempts).toBe(2);
    expect(t.fake.submitted).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("ответ 5xx при отправке — как сетевой сбой: submitting и сверка опросом, без слепого повтора", async () => {
    let attempts = 0;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attempts++;
          await fake.submit(task);
          throw new Error("Runware ответил 502");
        },
      }),
    });
    const { id } = await t.launch();
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("submitting");

    while (t.timers.pending().length > 0) await t.step();
    expect(attempts).toBe(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("зависшая отправка одной генерации не держит отправку следующей", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          if (first) {
            first = false;
            await held;
          }
          return fake.submit(task);
        },
      }),
    });
    const a = await t.launch();
    t.jobs.kick();
    await expect.poll(async () => (await t.generation(a.id)).status).toBe("submitting");
    const b = await t.launch();
    t.jobs.kick();
    await expect.poll(async () => (await t.generation(b.id)).status, { timeout: 2000 }).toBe("running");
    release();
    await t.jobs.idle();
    expect((await t.generation(a.id)).status).toBe("running");
  });

  it("сбой базы после захвата: генерация не застревает в submitting, позже уходит и заканчивается", async () => {
    // Срок длиннее окна сверки отправки: генерация должна дойти до результата, а не до возврата по сроку.
    const t = await setup({ timeoutMs: 300_000 });
    let failInsert = true;
    // Первая запись задач поставщика падает, как при обрыве соединения с базой.
    const db = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "insert")
          return (table: unknown) => {
            if (table === providerTasks && failInsert) {
              failInsert = false;
              throw new Error("Connection terminated unexpectedly");
            }
            return target.insert(table as typeof providerTasks);
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const jobs = createGenerationJobs({ ...t.deps, db, provider: t.provider, timers: t.timers });
    stops.push(() => jobs.stop());
    const { id } = await t.launch();
    jobs.kick();
    await jobs.idle();
    expect((await t.generation(id)).status).toBe("submitting");
    expect(t.timers.pending().length).toBeGreaterThan(0);

    while (t.timers.pending().length > 0) await t.step(jobs);
    expect(t.fake.submitted).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("429 Retry-After одного набора ключей не задерживает опрос здорового набора ключей", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ generationTimeoutMs: 60_000, publicBaseUrl: "https://creator.example.com" });

    const keySetA = crypto.randomUUID();
    const keySetB = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values([
      {
        id: keySetA,
        name: "Набор A (429)",
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof-429-a",
        elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-429-a/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, keySetA, "tok-a"),
        elevenlabsMcpLastStatus: "connected",
      },
      {
        id: keySetB,
        name: "Набор B (здоровый)",
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof-429-b",
        elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-429-b/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, keySetB, "tok-b"),
        elevenlabsMcpLastStatus: "connected",
      },
    ]);

    const fakeA = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    const fakeB = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    let pollsA = 0;
    let pollsB = 0;
    const adapterA: ImageProvider = {
      ...fakeA,
      poll: async () => {
        pollsA++;
        throw new ProviderPollError("429", 120_000);
      },
    };
    const adapterB: ImageProvider = {
      ...fakeB,
      poll: async (ids, opts) => {
        pollsB++;
        return fakeB.poll(ids, opts);
      },
    };
    const registry: KeySetRegistry = {
      status: async (id) => ({ id, name: id, enabled: true, archived: false, broken: false }),
      access: async () => ({ elevenlabs: { prices: ELEVENLABS_PRICES } }),
      load: async () => {},
      adapter: (name, id) => (name !== "elevenlabs" ? undefined : id === keySetA ? adapterA : id === keySetB ? adapterB : undefined),
      adapters: () => [adapterA, adapterB],
      invalidate: () => {},
    };

    const { app, deps } = createTestApp(db, { clock, config, keySets: registry });
    const userA = await loginAs(db, { balance: START_BALANCE, keySetId: keySetA });
    const userB = await loginAs(db, { balance: START_BALANCE, keySetId: keySetB });
    const jobs = createGenerationJobs({ ...deps, timers });
    stops.push(() => jobs.stop());

    const resA = await app.request("/api/generations", jsonRequest(userA.headers, launchBody({ prompt: "[fake:hang] A", count: 1 })));
    const resB = await app.request("/api/generations", jsonRequest(userB.headers, launchBody({ prompt: "B", count: 1 })));
    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    const idA = (await resA.json()).generation.id as string;
    const idB = (await resB.json()).generation.id as string;

    const startedAt = clock.ms();
    jobs.kick();
    await jobs.idle();

    // Первый опрос на ~2с: A бросает 429 (Retry-After 120s), B отдаёт готовую картинку!
    // Если бы 429 был глобальным, следующий таймер ушёл бы в 60с и A/B ждали бы дедлайн.
    // Проверим также случай, когда B готов только на 2-м опросе (через 5с):
    const resB2 = await app.request("/api/generations", jsonRequest(userB.headers, launchBody({ prompt: "[fake:slow] B2", count: 1 })));
    expect(resB2.status).toBe(201);
    const idB2 = (await resB2.json()).generation.id as string;
    jobs.kick();
    await jobs.idle();

    // Крутим таймеры пока B и B2 не завершатся — должно уложиться сильно раньше 60с дедлайна!
    for (let i = 0; i < 10; i++) {
      const [gB] = await db.select().from(generations).where(eq(generations.id, idB));
      const [gB2] = await db.select().from(generations).where(eq(generations.id, idB2));
      if (gB?.status === "completed" && gB2?.status === "completed") break;
      timers.fireNext();
      await jobs.idle();
    }
    const [gA] = await db.select().from(generations).where(eq(generations.id, idA));
    const [gB] = await db.select().from(generations).where(eq(generations.id, idB));
    const [gB2] = await db.select().from(generations).where(eq(generations.id, idB2));
    expect(gB!.status).toBe("completed");
    expect(gB2!.status).toBe("completed");
    expect(clock.ms() - startedAt).toBeLessThan(20_000);
    // Набор A был опрошен ровно 1 раз (уважает свой Retry-After 120s) и остался в работе до срока
    expect(pollsA).toBe(1);
    expect(pollsB).toBeGreaterThanOrEqual(2);
    expect(gA!.status).toBe("running");
  });

  it("разовый сбой загрузки набора ключей не вешает queued-задачу навсегда; постоянно отсутствующий адаптер закрывает queued по сроку", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-21T10:00:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ generationTimeoutMs: 30_000, publicBaseUrl: "https://creator.example.com" });

    const keySetFlaky = crypto.randomUUID();
    const keySetGone = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values([
      {
        id: keySetFlaky,
        name: "Временный сбой",
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof-flaky",
        elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-flaky/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, keySetFlaky, "tok-flaky"),
        elevenlabsMcpLastStatus: "connected",
      },
      {
        id: keySetGone,
        name: "Без адаптера",
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof-gone",
        elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-gone/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, keySetGone, "tok-gone"),
        elevenlabsMcpLastStatus: "connected",
      },
    ]);

    const fake = createFakeProvider({ delayMs: 500, now: () => clock.ms() });
    let loadCalls = 0;
    let flakyLoaded = false;
    const registry: KeySetRegistry = {
      status: async (id) => ({ id, name: id, enabled: true, archived: false, broken: false }),
      access: async () => ({ elevenlabs: { prices: ELEVENLABS_PRICES } }),
      load: async (ids) => {
        for (const id of ids) {
          if (id === keySetFlaky) {
            loadCalls++;
            if (loadCalls >= 2) flakyLoaded = true;
          }
        }
      },
      adapter: (name, id) => (name === "elevenlabs" && id === keySetFlaky && flakyLoaded ? fake : undefined),
      adapters: () => (flakyLoaded ? [fake] : []),
      invalidate: () => {},
    };

    const { app, deps } = createTestApp(db, { clock, config, keySets: registry });
    const userFlaky = await loginAs(db, { balance: START_BALANCE, keySetId: keySetFlaky });
    const userGone = await loginAs(db, { balance: START_BALANCE, keySetId: keySetGone });
    const jobs = createGenerationJobs({ ...deps, timers });
    stops.push(() => jobs.stop());

    const r1 = await app.request("/api/generations", jsonRequest(userFlaky.headers, launchBody({ count: 1 })));
    const r2 = await app.request("/api/generations", jsonRequest(userGone.headers, launchBody({ count: 1 })));
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const idFlaky = (await r1.json()).generation.id as string;
    const idGone = (await r2.json()).generation.id as string;

    // Первый проход: адаптер обоих не загрузился → должен быть запланирован таймер повтора!
    jobs.kick();
    await jobs.idle();
    expect((await db.select().from(generations).where(eq(generations.id, idFlaky)))[0]!.status).toBe("queued");
    expect(timers.pending().length).toBeGreaterThan(0);

    // Крутим таймеры: flaky подгрузится и завершится, а gone закроется по сроку с возвратом
    for (let i = 0; i < 20 && timers.pending().length > 0; i++) {
      timers.fireNext();
      await jobs.idle();
    }
    const [gFlaky] = await db.select().from(generations).where(eq(generations.id, idFlaky));
    const [gGone] = await db.select().from(generations).where(eq(generations.id, idGone));
    expect(gFlaky!.status).toBe("completed");
    expect(gGone!.status).toBe("failed");
    expect(gGone!.errorCode).toBe("timeout");
    const [balGone] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, userGone.user.id));
    expect(balGone!.balance).toBe(START_BALANCE);
  });

  it("резервный таймер (safetySweepMs) закрывает просроченную платную local-работу даже при потере сигнала", async () => {
    const t = await setup({ timeoutMs: 20_000 });
    const session = await loginAs(t.db, { balance: 300 });
    const jobs = createGenerationJobs({ ...t.deps, provider: t.provider, timers: t.timers, safetySweepMs: 60_000 });
    stops.push(() => jobs.stop());

    await jobs.start();
    await jobs.idle();

    const genId = newId();
    const now = t.clock.now();
    await withTransaction(t.db, async (tx) => {
      await tx.insert(generations).values({
        id: genId,
        providerTaskId: newProviderTaskId(),
        provider: "local",
        userId: session.user.id,
        clientId: newId(),
        prompt: "Удалить фон",
        modelId: "background-removal",
        params: { resolution: "1K", aspect: "1:1", width: 512, height: 512, background: "transparent" },
        count: 1,
        pricePerImage: 30,
        priceTotal: 30,
        priceVersion: "test",
        status: "running",
        submittedAt: now,
        deadlineAt: new Date(now.getTime() + 15_000),
      });
      await credits.charge(t.deps, tx, { userId: session.user.id, generationId: genId, amount: 30 });
    });

    // Ни kick(), ни wake() не вызывались — сработает резервный таймер и закроет просроченную работу
    for (let i = 0; i < 5 && (await t.generation(genId)).status !== "failed"; i++) {
      expect(await t.step(jobs)).not.toBeNull();
    }
    expect(await t.generation(genId)).toMatchObject({ status: "failed", errorCode: "timeout" });
    const [bal] = await t.db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id));
    expect(bal!.balance).toBe(300);
  });

  it("expireOverdue не трогает бесплатные правки из edit_saves, а failGeneration с onlyIfOverdue перепроверяет deadlineAt под блокировкой", async () => {
    const t = await setup({ timeoutMs: 20_000 });
    const session = await loginAs(t.db, { balance: 500 });
    const now = t.clock.now();

    // 1. Бесплатная правка в edit_saves с истёкшим deadlineAt — expireOverdue её пропускает
    const editGenId = newId();
    await t.db.insert(generations).values({
      id: editGenId,
      providerTaskId: newProviderTaskId(),
      provider: "local",
      userId: session.user.id,
      clientId: newId(),
      prompt: "Обработка",
      modelId: "color",
      params: { resolution: "1K", aspect: "1:1", width: 512, height: 512 },
      count: 1,
      pricePerImage: 0,
      priceTotal: 0,
      priceVersion: "test",
      status: "running",
      submittedAt: now,
      deadlineAt: new Date(now.getTime() - 10_000),
    });
    await t.db.insert(editSaves).values({ generationId: editGenId, leaseUntil: now, attempts: 1, createdAt: now });

    await t.jobs.start();
    await t.jobs.idle();
    expect((await t.generation(editGenId)).status).toBe("running");

    // 2. failGeneration с onlyIfOverdue: true не отменяет работу, если deadlineAt уже продлили (> now)
    const { id: activeId } = await t.launch({ count: 1 });
    await t.db.update(generations).set({ status: "running", deadlineAt: new Date(t.clock.ms() + 60_000) }).where(eq(generations.id, activeId));

    await failGeneration(t.deps, activeId, "timeout", "generation deadline exceeded", { onlyIfOverdue: true });
    expect((await t.generation(activeId)).status).toBe("running");
    expect(await t.refunds(activeId)).toHaveLength(0);

    // Как только время доходит до deadlineAt — onlyIfOverdue: true честно закрывает работу
    t.clock.advance(60_000);
    await failGeneration(t.deps, activeId, "timeout", "generation deadline exceeded", { onlyIfOverdue: true });
    expect(await t.generation(activeId)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(await t.refunds(activeId)).toHaveLength(1);
  });

  it("F4: safetySweep подхватывает осиротевшую queued-генерацию без NOTIFY", async () => {
    const t = await setup({ timeoutMs: 120_000 });
    const jobs = createGenerationJobs({ ...t.deps, provider: t.provider, timers: t.timers, safetySweepMs: 60_000 });
    stops.push(() => jobs.stop());

    await jobs.start();
    await jobs.idle();

    // Создаём queued-генерацию напрямую, НЕ вызывая kick() / wake() (имитация потерянного NOTIFY)
    const { id } = await t.launch({ count: 1 });
    expect((await t.generation(id)).status).toBe("queued");

    // Тик safetySweep подхватывает queued-генерацию и отправляет её провайдеру
    expect(await t.step(jobs)).not.toBeNull();
    await jobs.idle();
    expect(["submitting", "running", "completed"]).toContain((await t.generation(id)).status);
  });

  it("F17: wake() сдвигает далёкий таймер опроса, когда появляется свежая внешняя задача", async () => {
    const t = await setup({ timeoutMs: 300_000, pollTiming: { firstMs: 1_000, stepMs: 500, maxMs: 5_000, videoFastMs: 5_000 } });
    const session = await loginAs(t.db, { balance: 1_000 });
    const now = t.clock.now();

    // 1. В базе есть позднее видео (lateWatchUntil), опрос которого уходит на 60с
    const lateGenId = newId();
    const lateExtId = newProviderTaskId();
    await t.db.insert(generations).values({
      id: lateGenId,
      providerTaskId: lateExtId,
      provider: "elevenlabs",
      userId: session.user.id,
      clientId: newId(),
      prompt: "позднее видео",
      modelId: "kling-4.0",
      kind: "video",
      params: { kind: "video", mode: "t2v", duration: 5, resolution: "720p", aspect: "16:9", sound: "off" },
      count: 1,
      pricePerImage: 100,
      priceTotal: 100,
      priceVersion: "test",
      status: "failed",
      submittedAt: new Date(now.getTime() - 120_000),
      deadlineAt: new Date(now.getTime() - 10_000),
      lateWatchUntil: new Date(now.getTime() + 600_000),
      createdAt: new Date(now.getTime() - 120_000),
    });
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: lateGenId,
      provider: "elevenlabs",
      externalId: lateExtId,
      idempotencyKey: lateExtId,
      status: "running",
      submittedAt: new Date(now.getTime() - 120_000),
      createdAt: new Date(now.getTime() - 120_000),
    });

    await t.jobs.start();
    await t.jobs.idle();
    // Первый pollPass поставит taskDue для позднего видео на +60_000 мс
    expect(await t.step()).not.toBeNull();
    const farDelay = Math.min(...t.timers.pending().map((p) => p.inMs));
    expect(farDelay).toBeGreaterThanOrEqual(50_000);

    // 2. Появляется свежая внешняя задача (running, ещё не опрашивалась)
    const freshGenId = newId();
    const freshExtId = newProviderTaskId();
    await t.db.insert(generations).values({
      id: freshGenId,
      providerTaskId: freshExtId,
      provider: "elevenlabs",
      userId: session.user.id,
      clientId: newId(),
      prompt: "свежая картинка",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "test",
      status: "running",
      submittedAt: t.clock.now(),
      deadlineAt: new Date(t.clock.ms() + 120_000),
      createdAt: t.clock.now(),
    });
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: freshGenId,
      provider: "elevenlabs",
      externalId: freshExtId,
      idempotencyKey: freshExtId,
      status: "running",
      submittedAt: t.clock.now(),
      createdAt: t.clock.now(),
    });

    t.jobs.wake();
    await t.jobs.idle();

    const nearDelay = Math.min(...t.timers.pending().map((p) => p.inMs));
    expect(nearDelay).toBeLessThanOrEqual(1_000);
  });

  it("Audit8 F6: MediaUploadError с retryAfterMs=60_000 ставит повтор загрузки медиа с задержкой >= 60с, а не 10с", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T10:00:00.000Z"));
    const timers = createManualTimers(clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    let uploadAttempts = 0;
    const rateLimitedProvider: ImageProvider = {
      ...fake,
      async uploadImage() {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          throw new MediaUploadError("Сервис временно недоступен", true, "provider_unavailable", false, 60_000);
        }
        return "uploaded-img-id";
      },
    };
    const config = testConfig({ generationTimeoutMs: 300_000 });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: 10_000 });
    const jobs = createGenerationJobs({ ...deps, provider: rateLimitedProvider, timers });
    stops.push(() => jobs.stop());

    // Загружаем референс-картинку
    const { default: sharp } = await import("sharp");
    const png = await sharp({ create: { width: 160, height: 160, channels: 3, background: "#4488cc" } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new File([png], "ref.png", { type: "image/png" }));
    const uploadRes = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
    expect([200, 201]).toContain(uploadRes.status);
    const refId = ((await uploadRes.json()) as { id: string }).id;

    const launchRes = await app.request(
      "/api/generations",
      jsonRequest(session.headers, launchBody({ count: 1, referenceIds: [refId] })),
    );
    expect(launchRes.status).toBe(201);
    const genId = ((await launchRes.json()) as { generation: { id: string } }).generation.id;

    const startMs = clock.ms();
    jobs.kick();
    await jobs.idle();

    expect(uploadAttempts).toBe(1);
    const [gen] = await db.select().from(generations).where(eq(generations.id, genId));
    expect(gen!.status).toBe("queued");
    const retryAfterAt = Date.parse(String((gen!.params as Record<string, unknown>).retryAfterAt));
    expect(retryAfterAt - startMs).toBeGreaterThanOrEqual(60_000);

    const delays = timers.pending().map((p) => p.inMs);
    expect(delays.length).toBeGreaterThan(0);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(60_000);
  });

  it("Audit13 Task1: локальная ошибка ProviderPollError (abortBatch=false) у submitting-задачи не блокирует pollRunning для готовой running-задачи того же набора", async () => {
    const t = await setup({
      timeoutMs: 120_000,
      wrap: (fake) => ({
        ...fake,
        poll: async (ids, options) => {
          if (ids.includes("flow:stuck-submit-1")) {
            throw new ProviderPollError("local parse error", 60_000, false);
          }
          return fake.poll(ids, options);
        },
      }),
    });

    // 1. Запускаем обычную running-задачу в том же наборе
    const { id: runningId } = await t.launch({ prompt: "здоровая работа", count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(runningId)).status).toBe("running");

    // 2. В том же наборе есть зависшая submitting-задача с externalId, чей опрос падает локальной ошибкой (abortBatch=false)
    const { id: stuckId } = await t.launch({ prompt: "зависшая отправка", count: 1 });
    const staleAt = new Date(t.clock.ms() - 120_000);
    await t.db.update(generations).set({ status: "submitting", submittedAt: staleAt }).where(eq(generations.id, stuckId));
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: stuckId,
      provider: "elevenlabs",
      attempt: 1,
      variantIndex: null,
      idempotencyKey: `${stuckId}:all:1`,
      externalId: "flow:stuck-submit-1",
      status: "submitting",
      submittedAt: staleAt,
    });

    // Один шаг опроса: verifySubmitting получает abortBatch=false по stuckId,
    // но НЕ ставит групповой backoff → pollRunning тут же забирает готовую runningId!
    t.clock.advance(2_000);
    await t.step();

    expect((await t.generation(runningId)).status).toBe("completed");
    expect((await t.generation(stuckId)).status).toBe("submitting");
  });

  it("Audit13 Task3(а): единичный unknown_task по flow:<id> при uncertainSubmit=fail не возвращает задачу в queued и не делает повторную отправку", async () => {
    let submitCalls = 0;
    let pollCalls = 0;
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const t = await setup({
      timeoutMs: 10 * 60_000,
      wrap: (fake) => ({
        ...fake,
        taskIds: "theirs",
        uncertainSubmit: "fail",
        submit: async (_task, options) => {
          submitCalls += 1;
          await options?.onExternalId?.("flow:fl_delayed_1");
          throw new Error("socket hang up after runFlowNodes");
        },
        poll: async (ids) => {
          pollCalls += 1;
          if (pollCalls === 1) {
            return ids.map((taskId) => ({ kind: "unknown_task" as const, taskId }));
          }
          return ids.map((taskId) => ({
            kind: "image" as const,
            taskId,
            imageId: "img_delayed_1",
            url: `data:image/png;base64,${pngBase64}`,
            costUsd: null,
          }));
        },
      }),
    });

    const { id } = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();

    expect(submitCalls).toBe(1);
    expect((await t.generation(id)).status).toBe("submitting");

    // 1-й опрос verifySubmitting: получил unknown_task → задача НЕ возвращена в queued и не переотправлена
    await t.step();
    expect(pollCalls).toBe(1);
    expect(submitCalls).toBe(1);
    expect((await t.generation(id)).status).toBe("submitting");

    // 2-й опрос verifySubmitting: поставщик отдал готовую картинку → completed без двойного запуска!
    await t.step();
    expect(pollCalls).toBe(2);
    expect(submitCalls).toBe(1);
    expect((await t.generation(id)).status).toBe("completed");
    expect(await t.refunds(id)).toHaveLength(0);
  });

  it("Audit13 Task3(б): устойчиво отсутствующий flow:<id> при uncertainSubmit=fail после grace закрывается ошибкой с возвратом, не вися до дедлайна", async () => {
    let submitCalls = 0;
    let pollCalls = 0;
    const t = await setup({
      timeoutMs: 45 * 60_000,
      wrap: (fake) => ({
        ...fake,
        taskIds: "theirs",
        uncertainSubmit: "fail",
        submit: async (_task, options) => {
          submitCalls += 1;
          await options?.onExternalId?.("flow:fl_ghost_1");
          throw new Error("502 before flow started");
        },
        poll: async (ids) => {
          pollCalls += 1;
          return ids.map((taskId) => ({ kind: "unknown_task" as const, taskId }));
        },
      }),
    });

    const startedAt = t.clock.ms();
    const { id } = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();

    for (let i = 0; i < 60 && (await t.generation(id)).status === "submitting"; i++) {
      expect(await t.step()).not.toBeNull();
    }

    const elapsed = t.clock.ms() - startedAt;
    expect(submitCalls).toBe(1);
    expect(pollCalls).toBeGreaterThanOrEqual(LOST_TASK_MISSES);
    expect(elapsed).toBeGreaterThanOrEqual(LOST_TASK_GRACE_MS);
    expect(elapsed).toBeLessThan(10 * 60_000);
    expect(await t.generation(id)).toMatchObject({ status: "failed", errorCode: "provider_unavailable" });
    expect(await t.refunds(id)).toHaveLength(1);
    expect(await t.balance()).toBe(START_BALANCE);
  });

  it("Audit13 Task5: 200 отложенных queued-генераций не блокируют отправку 201-й готовой задачи", async () => {
    const t = await setup({ timeoutMs: 300_000 });
    const session = await loginAs(t.db, { balance: 100_000 });
    const baseMs = t.clock.ms() - 60_000;
    const retryAfterAt = new Date(t.clock.ms() + 180_000).toISOString();
    const deadlineAt = new Date(t.clock.ms() + 300_000);

    // Засеваем ровно SUBMIT_BATCH_LIMIT (200) отложенных задач в queued (старше нашей 201-й)
    const deferredRows = Array.from({ length: SUBMIT_BATCH_LIMIT }, (_, i) => ({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs" as const,
      userId: session.user.id,
      clientId: newId(),
      prompt: `deferred-${i}`,
      modelId: "gpt-image-2.5-flare",
      params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024, retryAfterAt },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "test",
      status: "queued" as const,
      deadlineAt,
      createdAt: new Date(baseMs + i),
    }));
    await t.db.insert(generations).values(deferredRows);

    // 201-я готовая задача — должна отправиться сразу в этом же submitPass!
    const { id: readyId } = await t.launch({ prompt: "201-я готовая задача", count: 1 });

    t.jobs.kick();
    await t.jobs.idle();

    expect(["submitting", "running", "completed"]).toContain((await t.generation(readyId)).status);
    expect(t.fake.submitted.some((task) => task.prompt === "201-я готовая задача")).toBe(true);
  });

  it("Audit14A Task1 (helium#1): при частичном успехе в pollRunning индивидуальный retryAfterMs из onTaskError не перетирается меньшим pollInterval", async () => {
    const polledBatches: string[][] = [];
    let pollCalls = 0;
    const t = await setup({
      timeoutMs: 120_000,
      pollTiming: { firstMs: 2_000, stepMs: 0, maxMs: 2_000, videoFastMs: 2_000 },
      wrap: (fake) => ({
        ...fake,
        minPollIntervalMs: 2_000,
        poll: async (ids, options) => {
          pollCalls += 1;
          polledBatches.push([...ids]);
          if (pollCalls === 1) {
            const [firstId, secondId] = ids;
            const evFirst = { kind: "processing" as const, taskId: firstId! };
            await options?.onEvent?.(evFirst);
            options?.onTaskError?.(secondId!, 20_000);
            return [evFirst];
          }
          return fake.poll(ids, options);
        },
      }),
    });

    const a = await t.launch({ prompt: "[fake:hang] a", count: 1 });
    const b = await t.launch({ prompt: "[fake:hang] b", count: 1 });
    t.jobs.kick();
    await t.jobs.idle();

    const extA = (await t.generation(a.id)).providerTaskId;
    const extB = (await t.generation(b.id)).providerTaskId;

    // 1-й опрос на t=2с: обе задачи в пачке; первая — processing, вторая — onTaskError(20_000)
    await t.step();
    expect(polledBatches).toHaveLength(1);
    const firstBatch = polledBatches[0]!;
    expect(new Set(firstBatch)).toEqual(new Set([extA, extB]));
    const okExt = firstBatch[0]!;
    const errExt = firstBatch[1]!;

    // Через +2с (t=4с): опрашивается только okExt; errExt ждёт свои 20с!
    await t.step();
    expect(polledBatches).toHaveLength(2);
    expect(polledBatches[1]).toEqual([okExt]);

    // Сдвигаемся за +20с: теперь errExt снова попадает в опрос
    t.clock.advance(20_000);
    await t.step();
    expect(polledBatches.at(-1)).toContain(errExt);
  });

  it("Audit14A Task1 (helium#2): в verifySubmitting при локальной ошибке всех задач каждая получает свой retryAfterMs из onTaskError", async () => {
    const polledBatches: string[][] = [];
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    let pollCalls = 0;
    const t = await setup({
      timeoutMs: 120_000,
      pollTiming: { firstMs: 2_000, stepMs: 0, maxMs: 2_000, videoFastMs: 2_000 },
      wrap: (fake) => ({
        ...fake,
        taskIds: "theirs",
        uncertainSubmit: "fail",
        poll: async (ids, options) => {
          pollCalls += 1;
          polledBatches.push([...ids]);
          if (pollCalls === 1) {
            // A просит 30с, B просит 5с; poll бросает firstError с 30с
            options?.onTaskError?.("flow:sub-a", 30_000);
            options?.onTaskError?.("flow:sub-b", 5_000);
            throw new ProviderPollError("err A", 30_000, false);
          }
          return ids.map((taskId) => ({
            kind: "image" as const,
            taskId,
            imageId: `img_${taskId}`,
            url: `data:image/png;base64,${pngBase64}`,
            costUsd: null,
          }));
        },
      }),
    });

    const a = await t.launch({ prompt: "sub A", count: 1 });
    const b = await t.launch({ prompt: "sub B", count: 1 });
    const staleAt = new Date(t.clock.ms() - 120_000);
    await t.db.update(generations).set({ status: "submitting", submittedAt: staleAt }).where(inArray(generations.id, [a.id, b.id]));
    await t.db.insert(providerTasks).values([
      {
        id: newId(),
        generationId: a.id,
        provider: "elevenlabs",
        attempt: 1,
        variantIndex: null,
        idempotencyKey: `${a.id}:all:1`,
        externalId: "flow:sub-a",
        status: "submitting",
        submittedAt: staleAt,
      },
      {
        id: newId(),
        generationId: b.id,
        provider: "elevenlabs",
        attempt: 1,
        variantIndex: null,
        idempotencyKey: `${b.id}:all:1`,
        externalId: "flow:sub-b",
        status: "submitting",
        submittedAt: staleAt,
      },
    ]);

    await t.jobs.start();
    await t.jobs.idle();
    // start() → recover() → verifySubmitting() вызвал poll #1: A отложена на 30с, B на 5с
    expect(polledBatches).toHaveLength(1);
    expect(new Set(polledBatches[0])).toEqual(new Set(["flow:sub-a", "flow:sub-b"]));

    // Через 6с (меньше 30с, больше 5с) крутим тики — B должна опроситься и завершиться, а A ещё ждёт 30с!
    for (let i = 0; i < 4; i++) await t.step();
    expect((await t.generation(b.id)).status).toBe("completed");
    expect((await t.generation(a.id)).status).toBe("submitting");
    expect(polledBatches.slice(1).every((batch) => !batch.includes("flow:sub-a"))).toBe(true);
    expect(polledBatches.slice(1).some((batch) => batch.includes("flow:sub-b"))).toBe(true);
  });

  it("Audit14A Task2 (astra#5): pollingNow не запускает повторный параллельный опрос задачи во время долгого poll, но опрашивает новую задачу", async () => {
    const polledBatches: string[][] = [];
    let releaseFirstPoll!: () => void;
    const firstPollGate = new Promise<void>((resolve) => (releaseFirstPoll = resolve));
    let firstPollEntered!: () => void;
    const firstPollEnteredPromise = new Promise<void>((resolve) => (firstPollEntered = resolve));
    let firstPoll = true;

    const t = await setup({
      timeoutMs: 120_000,
      pollTiming: { firstMs: 1_000, stepMs: 0, maxMs: 1_000, videoFastMs: 1_000 },
      wrap: (fake) => ({
        ...fake,
        poll: async (ids, options) => {
          polledBatches.push([...ids]);
          if (firstPoll) {
            firstPoll = false;
            firstPollEntered();
            await firstPollGate;
          }
          return fake.poll(ids, options);
        },
      }),
    });

    const a = await t.launch({ prompt: "медленный опрос А", count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    const extA = (await t.generation(a.id)).providerTaskId;

    // 1-й проход опроса захватывает А и зависает на firstPollGate
    try {
      t.timers.fireNext();
      await firstPollEnteredPromise;
      expect(polledBatches).toEqual([[extA]]);

      // Пока 1-й проход ещё держит А, приходит новая задача Б → sendOne ставит новый таймер опроса
      const b = await t.launch({ prompt: "новая задача Б", count: 1 });
      t.jobs.kick();
      await expect.poll(async () => (await t.generation(b.id)).status).toBe("running");
      const extB = (await t.generation(b.id)).providerTaskId;

      // Срабатывает таймер опроса во время активного 1-го прохода → 2-й проход опрашивает ТОЛЬКО Б, не дублируя А!
      t.timers.fireNext();
      await expect.poll(async () => (await t.generation(b.id)).status).toBe("completed");
      expect(polledBatches).toEqual([[extA], [extB]]);
    } finally {
      // Отпускаем 1-й проход — А спокойно завершается
      releaseFirstPoll();
      await t.jobs.idle();
    }
    expect((await t.generation(a.id)).status).toBe("completed");
  });
});
