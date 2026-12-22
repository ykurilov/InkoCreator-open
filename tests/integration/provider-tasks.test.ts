import { and, asc, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "@server/db/ids";
import { creditOperations, generations, keySets, providerTasks, results } from "@server/db/schema";
import { acceptProviderEvents, IMAGE_FILE_ATTEMPTS } from "@server/generation/accept";
import { claimQueued, createGenerationJobs, LOST_TASK_GRACE_MS, LOST_TASK_MISSES, POLL_MAX_MS, SUBMIT_SETTLE_MS } from "@server/generation/jobs";
import { mcpSyncKey, saveMcpSyncEvent } from "@server/generation/mcp-sync";
import type { AppEvent } from "@server/events/types";
import { readFile, storageFor } from "@server/files";
import { createKeySetRegistry } from "@server/key-sets/registry";
import { cipherOf, insertKeySet, sealMcpToken } from "@server/key-sets/repo";
import { createFakeProvider, type FakeProviderOptions } from "@server/providers/fake";
import { MediaUploadError, type GenerationProvider, type ImageTask } from "@server/providers/types";
import { loadServiceSettings, updateServiceSettings } from "@server/service-settings";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Задачи у поставщика: генерация работает через таблицу provider_tasks.
// Runware — одна задача на всю генерацию, номер задаём мы. Общий код генерации умеет и другой вид поставщика: задача
// на вариант, номер выдаёт он сам, повтор отправки с тем же ключом безопасен. Его проверяем подделкой под именем runware.

const testDb = useTestDatabase();
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await testDb.current.db
    .update(generations)
    .set({ status: "failed", lateWatchUntil: null })
    .where(inArray(generations.status, ["queued", "submitting", "running", "failed", "partial"]));
});

type Fake = ReturnType<typeof createFakeProvider>;

const VIDEO_TIMEOUT_MS = 45 * 60_000;
const VIDEO_LATE_WATCH_MS = 24 * 60 * 60_000;

/** Поставщик с задачей на вариант и своим номером задачи. */
const PER_VARIANT: FakeProviderOptions = { taskIds: "theirs", variantsPerTask: 1 };

async function setup(
  options: {
    perVariant?: FakeProviderOptions;
    wrap?: (fake: Fake) => GenerationProvider;
  } = {},
) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const timers = createManualTimers(clock);
  const runware = createFakeProvider({ delayMs: 1000, now: () => clock.ms(), ...(options.perVariant ? { ...PER_VARIANT, ...options.perVariant } : {}) });
  const runwareProvider = options.wrap?.(runware) ?? runware;
  const config = testConfig({ generationTimeoutMs: 10 * 60_000, videoGenerationTimeoutMs: VIDEO_TIMEOUT_MS, videoLateWatchMs: VIDEO_LATE_WATCH_MS });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: 10_000 });
  const newJobs = () => {
    const jobs = createGenerationJobs({ ...deps, providers: { elevenlabs: runwareProvider }, timers });
    stops.push(() => jobs.stop());
    return jobs;
  };
  const jobs = newJobs();

  async function launch(patch: Parameters<typeof launchBody>[0] = {}) {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody(patch)));
    expect(response.status).toBe(201);
    const id = (await response.json()).generation.id as string;
    return id;
  }
  async function launchVideo(patch: Parameters<typeof videoLaunchBody>[0] = {}) {
    const response = await app.request("/api/generations", jsonRequest(session.headers, videoLaunchBody(patch)));
    expect(response.status).toBe(201);
    const id = (await response.json()).generation.id as string;
    return id;
  }
  async function step(jobsInstance = jobs) {
    const ms = timers.fireNext();
    await jobsInstance.idle();
    return ms;
  }
  async function runOut(jobsInstance = jobs) {
    for (let i = 0; i < 200 && timers.pending().length > 0; i++) await step(jobsInstance);
  }
  const generation = async (id: string) => (await db.select().from(generations).where(eq(generations.id, id)))[0]!;
  const tasks = async (id: string) =>
    db.select().from(providerTasks).where(eq(providerTasks.generationId, id)).orderBy(asc(providerTasks.variantIndex));
  const variants = async (id: string) => db.select().from(results).where(eq(results.generationId, id)).orderBy(results.variantIndex);
  const refunds = async (id: string) =>
    db
      .select()
      .from(creditOperations)
      .where(and(eq(creditOperations.generationId, id), eq(creditOperations.kind, "refund")));
  const runwareTaskOf = async (id: string): Promise<ImageTask> => {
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

  return { app, db, deps, session, clock, timers, runware, jobs, newJobs, launch, launchVideo, step, runOut, generation, tasks, variants, refunds, runwareTaskOf };
}

describe("Runware через таблицу задач", () => {
  it("одна задача на генерацию: ключ и номер — taskUUID генерации; по готовности — completed с ценой", async () => {
    const t = await setup();
    const id = await t.launch({ count: 2 });
    expect((await t.generation(id)).provider).toBe("elevenlabs");
    t.jobs.kick();
    await t.jobs.idle();

    const { providerTaskId } = await t.generation(id);
    expect(await t.tasks(id)).toMatchObject([
      { provider: "elevenlabs", attempt: 1, variantIndex: null, idempotencyKey: providerTaskId, externalId: providerTaskId, status: "running" },
    ]);
    expect(t.runware.submitted).toHaveLength(1);
    expect(t.runware.submitted[0]).toMatchObject({ taskId: providerTaskId, count: 2 });

    await t.runOut();
    expect((await t.generation(id)).status).toBe("completed");
    const [task] = await t.tasks(id);
    expect(task).toMatchObject({ status: "completed" });
    expect(task!.completedAt).not.toBeNull();
  });
});

describe("поставщик с задачей на вариант и своим номером задачи ", () => {
  it("на каждый вариант своя задача со своим ключом повтора; результаты — в свои варианты; принятые задачи убираются", async () => {
    const t = await setup({ perVariant: {} });
    const id = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();

    expect(t.runware.submitted.map((task) => ({ taskId: task.taskId, count: task.count }))).toEqual([
      { taskId: `${id}:0:1`, count: 1 },
      { taskId: `${id}:1:1`, count: 1 },
    ]);
    const running = await t.tasks(id);
    expect(running).toMatchObject([
      { provider: "elevenlabs", attempt: 1, variantIndex: 0, idempotencyKey: `${id}:0:1`, status: "running" },
      { provider: "elevenlabs", attempt: 1, variantIndex: 1, idempotencyKey: `${id}:1:1`, status: "running" },
    ]);
    // Номер задачи выдал поставщик.
    expect(running.map((task) => task.externalId)).toEqual(t.runware.created);
    expect((await t.generation(id)).status).toBe("running");

    await t.runOut();
    expect((await t.generation(id)).status).toBe("completed");
    const variants = await t.variants(id);
    expect(variants.map((v) => v.status)).toEqual(["ready", "ready"]);
    // Вариант 0 — из задачи варианта 0: id картинки подделка строит из номера задачи.
    expect(variants[0]!.providerImageUuid?.startsWith(t.runware.created[0]!.slice(0, 24))).toBe(true);
    expect((await t.tasks(id)).map((task) => task.status)).toEqual(["completed", "completed"]);
    expect([...t.runware.released].sort()).toEqual([...t.runware.created].sort());
  });

  it("отказ задачи одного варианта → только этот вариант failed с возвратом, остальные готовы: partial", async () => {
    const t = await setup({ perVariant: { scenario: (task) => (task.taskId.endsWith(":1:1") ? "error" : "success") } });
    const id = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.runOut();

    const row = await t.generation(id);
    expect(row.status).toBe("partial");
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([
      ["ready", null],
      ["failed", "provider_unavailable"],
    ]);
    expect(await t.refunds(id)).toHaveLength(1);
    expect((await t.tasks(id)).map((task) => task.status)).toEqual(["completed", "failed"]);
  });

  it("отказ при отправке одного варианта: вариант failed с возвратом, другой делается дальше", async () => {
    const t = await setup({ perVariant: { scenario: (task) => (task.taskId.endsWith(":0:1") ? "rejected" : "success") } });
    const id = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("running");

    await t.runOut();
    expect((await t.generation(id)).status).toBe("partial");
    expect((await t.variants(id)).map((v) => [v.status, v.failureCode])).toEqual([
      ["failed", "invalid_request"],
      ["ready", null],
    ]);
    expect(await t.refunds(id)).toHaveLength(1);
  });

  it("вариант отказал, другой ещё в работе: возврат за отказавший сразу, с событием баланса; итог не возвращает второй раз", async () => {
    const t = await setup({ perVariant: { scenario: (task) => (task.taskId.endsWith(":0:1") ? "rejected" : "success") } });
    const events: AppEvent[] = [];
    t.deps.bus.subscribe(t.session.user.id, (event) => events.push(event));
    const id = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();

    expect((await t.generation(id)).status).toBe("running");
    const [refund] = await t.refunds(id);
    expect(refund).toMatchObject({ variantIndex: 0, amount: (await t.generation(id)).pricePerImage });
    expect(events.filter((e) => e.type === "balance").at(-1)).toMatchObject({ data: { balance: refund!.balanceAfter, reason: "refund" } });

    await t.runOut();
    expect((await t.generation(id)).status).toBe("partial");
    expect(await t.refunds(id)).toHaveLength(1);
    expect(events.filter((e) => e.type === "generation").at(-1)).toMatchObject({ data: { status: "partial", refunded: refund!.amount } });
  });

  it("неясный исход отправки: повтор с тем же ключом, вторая задача у поставщика не появляется", async () => {
    let attempts = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attempts++;
          const outcome = await fake.submit(task);
          if (attempts === 1) throw new Error("ECONNRESET");
          return outcome;
        },
      }),
    });
    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("submitting");

    await t.runOut();
    expect(attempts).toBe(2);
    expect(t.runware.submitted.map((task) => task.taskId)).toEqual([`${id}:0:1`, `${id}:0:1`]);
    expect(t.runware.created).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("поставщик без защиты от дублей (ElevenLabs): неясный исход — вариант failed с возвратом, второй платной задачи нет", async () => {
    let attempts = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        uncertainSubmit: "fail",
        submit: async (task) => {
          attempts++;
          const outcome = await fake.submit(task);
          // Поставщик задачу создал, а ответ до нас не дошёл.
          if (task.taskId.endsWith(":0:1")) throw new Error("ETIMEDOUT");
          return outcome;
        },
      }),
    });
    const id = await t.launch({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.runOut();

    expect(attempts).toBe(2);
    expect(t.runware.submitted.filter((task) => task.taskId.startsWith(`${id}:0:`))).toHaveLength(1);
    expect((await t.tasks(id)).map((task) => task.status)).toEqual(["failed", "completed"]);
    expect((await t.variants(id)).map((variant) => variant.status)).toEqual(["failed", "ready"]);
    expect(await t.refunds(id)).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("partial");
  });

  it("поставщик со своими номерами сначала не знает задачу (404): ждём, а не считаем её пропавшей", async () => {
    let misses = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        poll: async (ids, options) => {
          // Первые 4 опроса свежую задачу поставщик не отдаёт.
          if (misses < 4) {
            misses++;
            return ids.map((taskId) => ({ kind: "unknown_task" as const, taskId }));
          }
          return fake.poll(ids, options);
        },
      }),
    });
    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    await t.runOut();
    expect(misses).toBe(4);
    expect((await t.generation(id)).status).toBe("completed");
    expect(await t.refunds(id)).toHaveLength(0);
  });

  it("задачи нет у поставщика и дольше допуска — вариант failed с возвратом", async () => {
    let polls = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        poll: async (ids) => {
          polls++;
          return ids.map((taskId) => ({ kind: "unknown_task" as const, taskId }));
        },
      }),
    });
    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    const started = t.clock.ms();
    await t.runOut();
    expect(polls).toBeGreaterThanOrEqual(LOST_TASK_MISSES);
    expect(t.clock.ms() - started).toBeGreaterThanOrEqual(LOST_TASK_GRACE_MS);
    expect((await t.tasks(id)).map((task) => task.status)).toEqual(["failed"]);
    expect(await t.refunds(id)).toHaveLength(1);
    expect((await t.generation(id)).status).toBe("failed");
  });

  it("поставщик просит опрашивать не чаще раза в минуту: задача не опрашивается чаще", async () => {
    const polls: { provider: string; at: number }[] = [];
    const t = await setup({
      perVariant: { minPollIntervalMs: 60_000, scenario: "hang" },
      wrap: (fake) => ({
        ...fake,
        poll: (ids, options) => {
          polls.push({ provider: "elevenlabs", at: Date.now() });
          return fake.poll(ids, options);
        },
      }),
    });
    // Модель без порога зависания: иначе через 2 минуты задача уйдёт на повтор, а новая опрашивается сразу.
    const id = await t.launch({ count: 1, prompt: "[fake:hang] кот", modelId: "nano-banana-2.1", quality: undefined });
    t.jobs.kick();
    await t.jobs.idle();
    const started = t.clock.ms();
    const taskPolls: number[] = [];
    while (t.clock.ms() - started < 5 * 60_000) {
      const before = polls.length;
      expect(await t.step()).not.toBeNull();
      if (polls.length > before) taskPolls.push(t.clock.ms() - started);
    }
    expect((await t.generation(id)).status).toBe("running");
    expect(taskPolls.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < taskPolls.length; i++) expect(taskPolls[i]! - taskPolls[i - 1]!).toBeGreaterThanOrEqual(60_000);
  });

  it("видео: срок вышел, пока один вариант в работе, а другой ждёт повтора отправки — поздний результат первого принимается", async () => {
    const t = await setup({
      perVariant: { scenario: "late" },
      wrap: (fake) => ({
        ...fake,
        // Вариант 1 поставщик всё время просит отложить: генерация возвращается в очередь, вариант 0 уже делается.
        submit: async (task) => (task.taskId.endsWith(":1:1") ? { kind: "retry_later", afterMs: 60 * 60_000 } : fake.submit(task)),
      }),
    });
    const id = await t.launchVideo({ count: 2 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("queued");
    expect((await t.tasks(id)).map((task) => task.status)).toEqual(["running", "queued"]);

    t.clock.advance(VIDEO_TIMEOUT_MS);
    t.jobs.kick();
    await t.jobs.idle();
    const expired = await t.generation(id);
    expect(expired).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(expired.lateWatchUntil).not.toBeNull();
    expect(await t.refunds(id)).toHaveLength(2);

    // Вариант 0 готов через 46 минут после запуска — уже после срока.
    for (let i = 0; i < 40 && (await t.variants(id))[0]!.status !== "ready"; i++) await t.step();
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready", "failed"]);
    expect((await t.generation(id)).status).toBe("partial");
  });

  it("восстановление подбирает застрявшую submitting-генерацию, чья задача уже вернулась в queued (сбой до settleSubmitted)", async () => {
    const t = await setup({ perVariant: {} });
    const id = await t.launch({ count: 1 });
    const staleAt = new Date(t.clock.ms() - SUBMIT_SETTLE_MS - 1_000);
    await t.db.update(generations).set({ status: "submitting", submittedAt: staleAt }).where(eq(generations.id, id));
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: id,
      provider: "elevenlabs",
      attempt: 1,
      variantIndex: 0,
      idempotencyKey: `${id}:0:1`,
      externalId: null,
      status: "queued",
      submittedAt: staleAt,
    });

    const restarted = t.newJobs();
    await restarted.start();
    await restarted.idle();
    await t.runOut(restarted);

    expect((await t.generation(id)).status).toBe("completed");
    expect(t.runware.submitted).toHaveLength(1);
  });

  it("отказ повторной попытки Runware (attempt 2) не закрывает генерацию, пока attempt 1 ещё в работе", async () => {
    let attemptCount = 0;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attemptCount += 1;
          if (attemptCount === 2) {
            return { kind: "rejected", code: "provider_no_funds", message: "no funds on retry" };
          }
          return fake.submit(task);
        },
      }),
    });
    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("running");

    // Добавляем fallback-попытку attempt 2 в queued и переводим генерацию в queued (как onRunwareStalled)
    const fallbackKey = crypto.randomUUID();
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: id,
      provider: "elevenlabs",
      attempt: 2,
      variantIndex: null,
      idempotencyKey: fallbackKey,
      externalId: fallbackKey,
      status: "queued",
    });
    await t.db.update(generations).set({ status: "queued" }).where(eq(generations.id, id));

    t.jobs.kick();
    await t.jobs.idle();

    // Генерация НЕ должна закрыться failed — attempt 1 всё ещё running и завершит работу!
    expect((await t.generation(id)).status).toBe("running");
    expect(await t.refunds(id)).toHaveLength(0);

    await t.runOut();
    expect((await t.generation(id)).status).toBe("completed");
    expect(await t.refunds(id)).toHaveLength(0);
  });

  it("mcp-sync: immediateEvent сохраняется в хранилище до running, переживает потерю RAM-кэша (рестарт) и удаляется при закрытии задачи", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T05:00:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ generationTimeoutMs: 10 * 60_000 });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: 10_000 });

    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    let savedExternalId = "";
    const makeSyncAdapter = (): GenerationProvider => ({
      name: "elevenlabs",
      resultHost: /.*/,
      taskIds: "theirs",
      variantsPerTask: 1,
      taskKey: ({ generationId, variantIndex, attempt }) => `${generationId}:${variantIndex ?? "all"}:${attempt}`,
      submit: async (task) => {
        const externalId = `mcp-sync:${task.taskId}`;
        savedExternalId = externalId;
        return {
          kind: "accepted",
          externalId,
          immediateEvent: { kind: "image", taskId: externalId, imageId: externalId, url: `data:image/png;base64,${pngBase64}`, costUsd: 0.02 },
        };
      },
      poll: async (ids, opts) => {
        const out = [];
        for (const id of ids) {
          const ev = await opts?.readSyncEvent?.(id);
          out.push(ev ?? { kind: "unknown_task" as const, taskId: id });
        }
        return out;
      },
      uploadMedia: async () => "m1",
      release: async () => {},
    });

    // Первый процесс: immediate accept падает при скачивании, задача остаётся running, но immediateEvent уже на диске
    const jobs1 = createGenerationJobs({
      ...deps,
      providers: { elevenlabs: makeSyncAdapter() },
      timers,
      fetchImage: async () => {
        throw new Error("transient crash during immediate accept");
      },
    });
    stops.push(() => jobs1.stop());
    const launchRes = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    expect(launchRes.status).toBe(201);
    const genId = (await launchRes.json()).generation.id as string;

    jobs1.kick();
    await jobs1.idle();
    expect((await db.select().from(generations).where(eq(generations.id, genId)))[0]!.status).toBe("running");
    expect(savedExternalId).toMatch(/^mcp-sync:/);

    // Второй процесс (после рестарта, без RAM-кэша): опрос читает сохранённый mcp-sync файл, завершает генерацию и удаляет файл
    const jobs2 = createGenerationJobs({ ...deps, providers: { elevenlabs: makeSyncAdapter() }, timers });
    stops.push(() => jobs2.stop());
    await jobs2.start();
    await jobs2.idle();
    for (let i = 0; i < 10; i++) {
      const [g] = await db.select().from(generations).where(eq(generations.id, genId));
      if (g?.status === "completed") break;
      timers.fireNext();
      await jobs2.idle();
    }
    expect((await db.select().from(generations).where(eq(generations.id, genId)))[0]!.status).toBe("completed");
    // После закрытия задачи временный файл mcp-sync должен быть удалён
    const { mcpSyncKey } = await import("@server/generation/mcp-sync");
    expect(await readFile(config, mcpSyncKey(savedExternalId))).toBeNull();
  });

  it("сбой taskOf на повторе 1 варианта не отменяет уже запущенный соседний вариант", async () => {
    let uploadAttempt = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        uploadImage: async () => {
          uploadAttempt += 1;
          if (uploadAttempt >= 2) throw new MediaUploadError("файл больше не принимается", false, "reference_rejected");
          return "https://im.runware.ai/ok.png";
        },
        submit: async (task) => (task.taskId.endsWith(":1:1") ? { kind: "retry_later", afterMs: 1_000 } : fake.submit(task)),
      }),
    });

    // Загружаем референс, чтобы вызывался uploadImage внутри taskOf
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#4488cc" } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new File([png], "ref.png", { type: "image/png" }));
    const uploadRes = await t.app.request("/api/references", { method: "POST", headers: t.session.headers, body: form });
    expect(uploadRes.status).toBe(201);
    const refId = ((await uploadRes.json()) as { id: string }).id;

    const id = await t.launch({ count: 2, referenceIds: [refId] });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("queued");
    expect((await t.tasks(id)).map((x) => x.status)).toEqual(["running", "queued"]);

    // Повтор для варианта 1: taskOf падает с неповторяемой ошибкой — вариант 0 НЕ должен быть отменён!
    await t.step();
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["pending", "failed"]);
    expect((await t.generation(id)).status).toBe("running");
    expect(await t.refunds(id)).toHaveLength(1);

    // Вариант 0 благополучно доходит по опросу → генерация завершается как partial
    await t.runOut();
    expect((await t.variants(id)).map((v) => v.status)).toEqual(["ready", "failed"]);
    expect((await t.generation(id)).status).toBe("partial");
    expect(await t.refunds(id)).toHaveLength(1);
  });

  it("settleSubmitted и recover не переводят генерацию в зависший running, когда все задачи уже failed", async () => {
    const t = await setup({ perVariant: {} });
    const id = await t.launch({ count: 2 });
    const staleAt = new Date(t.clock.ms() - SUBMIT_SETTLE_MS - 1_000);
    await t.db.update(generations).set({ status: "submitting", submittedAt: staleAt }).where(eq(generations.id, id));
    await t.db.insert(providerTasks).values([
      { id: newId(), generationId: id, provider: "elevenlabs", attempt: 1, variantIndex: 0, idempotencyKey: `${id}:0:1`, externalId: null, status: "failed", errorCode: "provider_unavailable", submittedAt: staleAt, completedAt: staleAt },
      { id: newId(), generationId: id, provider: "elevenlabs", attempt: 1, variantIndex: 1, idempotencyKey: `${id}:1:1`, externalId: null, status: "failed", errorCode: "provider_unavailable", submittedAt: staleAt, completedAt: staleAt },
    ]);

    const restarted = t.newJobs();
    await restarted.start();
    await restarted.idle();

    const gen = await t.generation(id);
    expect(gen.status).toBe("failed");
    expect((await t.variants(id)).every((v) => v.status === "failed")).toBe(true);
    expect(await t.refunds(id)).toHaveLength(2);
  });

  it("Retry-After сохраняется в generations.params.retryAfterAt, блокирует claimQueued на другой копии и учитывается после recover()", async () => {
    let attempts = 0;
    const t = await setup({
      perVariant: {},
      wrap: (fake) => ({
        ...fake,
        submit: async (task) => {
          attempts += 1;
          if (attempts === 1) return { kind: "retry_later", afterMs: 30_000 };
          return fake.submit(task);
        },
      }),
    });

    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    expect(attempts).toBe(1);

    const afterRetry = await t.generation(id);
    expect(afterRetry.status).toBe("queued");
    expect((afterRetry.params as Record<string, unknown>).retryAfterAt).toBe(new Date(t.clock.ms() + 30_000).toISOString());

    // Вторая копия до истечения паузы не может захватить генерацию через claimQueued
    expect(await claimQueued(t.deps, id)).toBe(false);

    // Рестарт (новый jobs без RAM notBefore): recover() НЕ отправляет задачу сразу, а ждёт retryAfterAt
    await t.jobs.stop();
    const restarted = t.newJobs();
    await restarted.start();
    await restarted.idle();
    expect(attempts).toBe(1);

    // Сдвигаем часы и отрабатываем запланированный таймер — задача отправляется, retryAfterAt очищается и всё завершается
    await t.runOut(restarted);
    expect(attempts).toBe(2);
    const done = await t.generation(id);
    expect(done.status).toBe("completed");
    expect((done.params as Record<string, unknown>).retryAfterAt).toBeUndefined();
  });

  it("storeImage: запись файлов идёт вне транзакции БД (нет взаимной блокировки пула) и чистит осиротевшие файлы при откате/дубле", async () => {
    const t = await setup();
    const id = await t.launch({ count: 1 });
    t.jobs.kick();
    await t.jobs.idle();
    const gen = await t.generation(id);
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const storage = storageFor(t.deps.config);
    const origPut = storage.put.bind(storage);
    const origTx = t.db.transaction.bind(t.db);
    let insideTx = false;
    let putCalledInsideTx = false;

    const txSpy = vi.spyOn(t.db, "transaction").mockImplementation(((...args: Parameters<typeof origTx>) => {
      const [fn, ...rest] = args;
      return origTx(async (tx) => {
        insideTx = true;
        try {
          return await fn(tx);
        } finally {
          insideTx = false;
        }
      }, ...rest);
    }) as typeof origTx);
    const putSpy = vi.spyOn(storage, "put").mockImplementation(async (key, data, mime) => {
      if (insideTx) putCalledInsideTx = true;
      return origPut(key, data, mime);
    });

    try {
      await acceptProviderEvents(t.deps, [
        { kind: "image", taskId: gen.providerTaskId, imageId: "img-outside-tx", url: `data:image/png;base64,${pngBase64}`, costUsd: 0.01 },
      ]);
    } finally {
      putSpy.mockRestore();
      txSpy.mockRestore();
    }

    expect(putCalledInsideTx).toBe(false);
    expect((await t.generation(id)).status).toBe("completed");
  });

  it("mcp-sync: сбой диска в saveMcpSyncEvent не ломает перевод в running и немедленный приём", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T06:00:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ generationTimeoutMs: 10 * 60_000 });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: 10_000 });
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

    const adapter: GenerationProvider = {
      name: "elevenlabs",
      resultHost: /.*/,
      taskIds: "theirs",
      uncertainSubmit: "fail",
      variantsPerTask: 1,
      taskKey: ({ generationId, variantIndex, attempt }) => `${generationId}:${variantIndex ?? "all"}:${attempt}`,
      submit: async (task) => {
        const externalId = `mcp-sync:${task.taskId}`;
        return {
          kind: "accepted",
          externalId,
          immediateEvent: { kind: "image", taskId: externalId, imageId: externalId, url: `data:image/png;base64,${pngBase64}`, costUsd: 0.02 },
        };
      },
      poll: async () => [],
      uploadMedia: async () => "m1",
      release: async () => {},
    };

    const storage = storageFor(config);
    const origPut = storage.put.bind(storage);
    const putSpy = vi.spyOn(storage, "put").mockImplementation(async (key, data, mime) => {
      if (key.startsWith("mcp-sync/")) throw new Error("ENOSPC: disk full");
      return origPut(key, data, mime);
    });

    const jobs = createGenerationJobs({ ...deps, providers: { elevenlabs: adapter }, timers });
    stops.push(() => jobs.stop());
    const res = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    expect(res.status).toBe(201);
    const genId = (await res.json()).generation.id as string;

    try {
      jobs.kick();
      await jobs.idle();
    } finally {
      putSpy.mockRestore();
    }

    expect((await db.select().from(generations).where(eq(generations.id, genId)))[0]!.status).toBe("completed");
  });

  it("mcp-sync: verifySubmitting восстанавливает ненумерованную задачу по файлу на диске и ждёт при ошибке I/O; closeFinishedTasks вызывает release при падении", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T06:30:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ generationTimeoutMs: 10 * 60_000 });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: 10_000 });
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const released: string[] = [];

    const adapter: GenerationProvider = {
      name: "elevenlabs",
      resultHost: /.*/,
      taskIds: "theirs",
      uncertainSubmit: "fail",
      variantsPerTask: 1,
      taskKey: ({ generationId, variantIndex, attempt }) => `${generationId}:${variantIndex ?? "all"}:${attempt}`,
      submit: async () => ({ kind: "rejected", code: "unknown", message: "unused" }),
      poll: async () => [],
      uploadMedia: async () => "m1",
      release: async (extId) => { released.push(extId); },
    };

    // 1. Ненумерованная MCP-задача, файл на диске есть, но сначала ошибка I/O → не закрывается как lost; затем чтение проходит → completed!
    const launchRes = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    const genId = (await launchRes.json()).generation.id as string;
    const staleAt = new Date(clock.ms() - SUBMIT_SETTLE_MS - 5_000);
    const idemp = `${genId}:0:1`;
    const syncId = `mcp-sync:${idemp}`;
    await db.update(generations).set({ status: "submitting", submittedAt: staleAt }).where(eq(generations.id, genId));
    await db.insert(providerTasks).values({
      id: newId(), generationId: genId, provider: "elevenlabs", attempt: 1, variantIndex: 0,
      idempotencyKey: idemp, externalId: null, status: "submitting", submittedAt: staleAt,
    });
    await saveMcpSyncEvent(config, syncId, { kind: "image", taskId: syncId, imageId: syncId, url: `data:image/png;base64,${pngBase64}`, costUsd: 0.02 });

    const storage = storageFor(config);
    const origGet = storage.get.bind(storage);
    let failRead = true;
    const getSpy = vi.spyOn(storage, "get").mockImplementation(async (key) => {
      if (failRead && key.startsWith("mcp-sync/")) throw new Error("EIO: transient disk error");
      return origGet(key);
    });

    const jobs = createGenerationJobs({ ...deps, providers: { elevenlabs: adapter }, timers });
    stops.push(() => jobs.stop());
    try {
      await jobs.start();
      await jobs.idle();
      // При ошибке I/O задача не должна закрыться failed/lost
      expect((await db.select().from(generations).where(eq(generations.id, genId)))[0]!.status).toBe("submitting");
      expect((await db.select().from(providerTasks).where(eq(providerTasks.generationId, genId)))[0]!.status).toBe("submitting");

      // Ошибка I/O прошла — следующий проход восстанавливает задачу из mcp-sync файла!
      failRead = false;
      timers.fireNext();
      await jobs.idle();
      expect((await db.select().from(generations).where(eq(generations.id, genId)))[0]!.status).toBe("completed");
      expect(released).toContain(syncId);
    } finally {
      getSpy.mockRestore();
    }

    // 2. Падение mcp-sync задачи (таймаут) → closeFinishedTasks всё равно вызывает adapter.release(externalId) и удаляет файл с диска
    const launchRes2 = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
    const genId2 = (await launchRes2.json()).generation.id as string;
    const syncId2 = `mcp-sync:${genId2}:0:1`;
    await saveMcpSyncEvent(config, syncId2, { kind: "image", taskId: syncId2, imageId: syncId2, url: `data:image/png;base64,${pngBase64}`, costUsd: 0.02 });
    await db.update(generations).set({ status: "running", deadlineAt: new Date(clock.ms() - 1000) }).where(eq(generations.id, genId2));
    await db.insert(providerTasks).values({
      id: newId(), generationId: genId2, provider: "elevenlabs", attempt: 1, variantIndex: 0,
      idempotencyKey: `${genId2}:0:1`, externalId: syncId2, status: "running", submittedAt: staleAt,
    });

    const jobs2 = createGenerationJobs({ ...deps, providers: { elevenlabs: adapter }, timers });
    stops.push(() => jobs2.stop());
    await jobs2.start();
    await jobs2.idle();
    expect((await db.select().from(generations).where(eq(generations.id, genId2)))[0]!.status).toBe("failed");
    expect(released).toContain(syncId2);
    expect(await readFile(config, mcpSyncKey(syncId2))).toBeNull();
  });

  it("Runware: при падении taskOf на 2-й попытке с живой 1-й попыткой 2-я помечается failed и нет бесконечного цикла", async () => {
    let uploadCalls = 0;
    const t = await setup({
      wrap: (fake) => ({
        ...fake,
        uploadImage: async () => {
          uploadCalls += 1;
          if (uploadCalls >= 2) throw new MediaUploadError("референс больше не принимается", false, "reference_rejected");
          return "https://im.runware.ai/ok.png";
        },
      }),
    });

    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 128, height: 128, channels: 3, background: "#4488cc" } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new File([png], "ref.png", { type: "image/png" }));
    const uploadRes = await t.app.request("/api/references", { method: "POST", headers: t.session.headers, body: form });
    expect(uploadRes.status).toBe(201);
    const refId = ((await uploadRes.json()) as { id: string }).id;

    const id = await t.launch({ count: 1, referenceIds: [refId] });
    t.jobs.kick();
    await t.jobs.idle();
    expect((await t.generation(id)).status).toBe("running");

    // Добавляем 2-ю попытку (как onRunwareStalled) и переводим генерацию в queued
    const fallbackKey = crypto.randomUUID();
    await t.db.insert(providerTasks).values({
      id: newId(), generationId: id, provider: "elevenlabs", attempt: 2, variantIndex: null,
      idempotencyKey: fallbackKey, externalId: fallbackKey, status: "queued",
    });
    await t.db.update(generations).set({ status: "queued" }).where(eq(generations.id, id));

    t.jobs.kick();
    await t.jobs.idle();

    // 2-я попытка должна стать failed, генерация вернуться в running (опрос 1-й попытки), а не оставаться queued!
    expect((await t.generation(id)).status).toBe("running");
    const tasks = await t.tasks(id);
    expect(tasks.find((x) => x.attempt === 1)!.status).toBe("running");
    expect(tasks.find((x) => x.attempt === 2)!.status).toBe("failed");

    await t.runOut();
    expect((await t.generation(id)).status).toBe("completed");
    expect(uploadCalls).toBe(2);
  });

  it("running-видео без адаптера не крутит опрос в цикле 0ms, а ставит задержку >= POLL_MAX_MS", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T07:00:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ videoGenerationTimeoutMs: VIDEO_TIMEOUT_MS, videoLateWatchMs: VIDEO_LATE_WATCH_MS });
    const { app, deps } = createTestApp(db, { clock, config });
    const session = await loginAs(db, { balance: 10_000 });

    const res = await app.request("/api/generations", jsonRequest(session.headers, videoLaunchBody({ duration: 5 })));
    expect(res.status).toBe(201);
    const genId = (await res.json()).generation.id as string;
    const [gen] = await db.select().from(generations).where(eq(generations.id, genId));
    await db.update(generations).set({ status: "running", submittedAt: clock.now() }).where(eq(generations.id, genId));
    await db.insert(providerTasks).values({
      id: newId(), generationId: genId, provider: "elevenlabs", attempt: 1, variantIndex: null,
      idempotencyKey: gen!.providerTaskId, externalId: gen!.providerTaskId, status: "running", submittedAt: clock.now(),
    });

    // Адаптера для runware нет (пустой providers: {})
    const jobs = createGenerationJobs({ ...deps, providers: {}, timers });
    stops.push(() => jobs.stop());
    await jobs.start();
    await jobs.idle();
    // Прогоняем первый запланированный pollPass
    timers.fireNext();
    await jobs.idle();

    const pendingDelays = timers.pending().map((p) => p.inMs);
    expect(pendingDelays.length).toBeGreaterThan(0);
    expect(Math.min(...pendingDelays)).toBeGreaterThanOrEqual(POLL_MAX_MS);
  });

  it("updateServiceSettings в параллельных вызовах с разными полями не затирает соседнюю форму", async () => {
    const db = testDb.current.db;
    const initial = await loadServiceSettings(db);
    await updateServiceSettings(db, { priceMarkup: 1, elevenlabsOverrides: {} });
    try {
      const [a, b] = await Promise.all([
        updateServiceSettings(db, { priceMarkup: 1.42 }),
        updateServiceSettings(db, { elevenlabsOverrides: { "seedream-5.5:1K": 123 } as never }),
      ]);
      expect(a.priceMarkup === 1.42 || b.priceMarkup === 1.42).toBe(true);
      const final = await loadServiceSettings(db);
      expect(final.priceMarkup).toBe(1.42);
      expect(final.elevenlabsOverrides).toEqual({ "seedream-5.5:1K": 123 });
    } finally {
      await updateServiceSettings(db, {
        priceMarkup: initial.priceMarkup,
        elevenlabsOverrides: initial.elevenlabsOverrides,
      });
    }
  });

  it("sendOne перезагружает устаревший кэш набора ключей, если updatedAt в БД изменился", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T07:30:00Z"));
    const timers = createManualTimers(clock);
    const config = testConfig({ imageProvider: "elevenlabs" });
    const cipher = cipherOf(config);
    const row = await insertKeySet(db, { name: "Fresh Key Set", enabled: true });
    const mcpUrl = `http://127.0.0.1:19999/api/profiles/fresh-${row.id.slice(0, 6)}/mcp`;
    await db
      .update(keySets)
      .set({
        elevenlabsMcpProfileId: `fresh-${row.id.slice(0, 6)}`,
        elevenlabsMcpUrl: mcpUrl,
        elevenlabsMcpToken: sealMcpToken(cipher, row.id, "mcp-key-v1"),
        elevenlabsMcpLastStatus: "connected",
      })
      .where(eq(keySets.id, row.id));
    const registry = createKeySetRegistry({ config, db });

    // Прогреваем кэш (TTL 5 с)
    await registry.load([row.id]);
    const adapterV1 = registry.adapter("elevenlabs", row.id);
    expect(adapterV1).toBeDefined();

    // Другая копия обновила токен MCP в БД (updatedAt стал новее), NOTIFY ещё не дошёл
    const newerAt = new Date(row.updatedAt.getTime() + 5_000);
    await db
      .update(keySets)
      .set({ elevenlabsMcpToken: sealMcpToken(cipher, row.id, "mcp-key-v2"), updatedAt: newerAt })
      .where(eq(keySets.id, row.id));

    // Запускаем реальный sendOne через createGenerationJobs (без override providers): он должен сам обновить кэш и взять mcp-key-v2
    const seenAuth: string[] = [];
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === mcpUrl) {
        seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ error: { code: -32000, message: "stop" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    });

    const { app, deps } = createTestApp(db, { clock, config, keySets: registry });
    const session = await loginAs(db, { balance: 10_000, keySetId: row.id });
    const jobs = createGenerationJobs({ ...deps, timers });
    stops.push(() => jobs.stop());

    try {
      const res = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1 })));
      expect(res.status).toBe(201);
      jobs.kick();
      await jobs.idle();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((header) => header === "Bearer mcp-key-v2")).toBe(true);
    expect(registry.adapter("elevenlabs", row.id)).not.toBe(adapterV1);
  });

  it("giveUpImage передаёт forTask: провал скачивания картинки старой попытки Runware не закрывает генерацию, пока жива 2-я попытка", async () => {
    const t = await setup();
    const id = await t.launch({ count: 1, prompt: "[fake:hang] кот" });
    t.jobs.kick();
    await t.jobs.idle();
    const gen = await t.generation(id);
    expect(gen.status).toBe("running");

    // Создаём активную 2-ю попытку Runware (как после stalled-fallback)
    const attempt2Key = crypto.randomUUID();
    await t.db.insert(providerTasks).values({
      id: newId(),
      generationId: id,
      provider: "elevenlabs",
      attempt: 2,
      variantIndex: null,
      idempotencyKey: attempt2Key,
      externalId: attempt2Key,
      status: "running",
    });

    // Старая попытка (attempt 1) присылает картинку, скачивание которой падает IMAGE_FILE_ATTEMPTS раз подряд → giveUpImage
    const deadEvent = [{ kind: "image" as const, taskId: gen.providerTaskId, imageId: "dead-old-attempt-img", url: "https://im.runware.ai/dead.png", costUsd: 0.01 }];
    for (let i = 0; i < IMAGE_FILE_ATTEMPTS; i++) {
      await acceptProviderEvents(
        {
          ...t.deps,
          fetchImage: async () => {
            throw new Error("скачивание картинки: HTTP 404");
          },
        },
        deadEvent,
      );
    }

    // Генерация НЕ должна закрыться — 2-я попытка ещё жива!
    expect((await t.generation(id)).status).toBe("running");
    expect((await t.variants(id))[0]!.status).toBe("pending");
    expect(await t.refunds(id)).toHaveLength(0);

    // 2-я попытка приносит нормальную картинку → генерация успешно завершается
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    await acceptProviderEvents(t.deps, [
      { kind: "image", taskId: attempt2Key, imageId: "good-attempt2-img", url: `data:image/png;base64,${pngBase64}`, costUsd: 0.01 },
    ]);
    expect((await t.generation(id)).status).toBe("completed");
    expect((await t.variants(id))[0]!.status).toBe("ready");
    expect(await t.refunds(id)).toHaveLength(0);
  });
});
