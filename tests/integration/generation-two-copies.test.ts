import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "@server/db/ids";
import { generationReferences, generations, references, users } from "@server/db/schema";
import { saveFile } from "@server/files/index";
import { createGenerationJobs, SUBMIT_SETTLE_MS } from "@server/generation/jobs";
import { createFakeProvider } from "@server/providers/fake";
import type { GenerationProvider, GenerationTask } from "@server/providers/types";
import type { LaunchRequest } from "@shared/api/generations";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Выкладка без простоя: старая и новая копии сервера какое-то время работают на одной базе, а старую могут
// остановить в любой момент. Задача должна уйти провайдеру ровно один раз, деньги — списаться один раз.

const testDb = useTestDatabase();
const START_BALANCE = 10_000;
const stops: Array<() => Promise<void>> = [];
const gates: Array<() => void> = [];

afterEach(async () => {
  // Упавший тест не должен оставить висящую отправку: иначе остановка копии ждёт её вечно.
  for (const open of gates.splice(0)) open();
  for (const stop of stops.splice(0)) await stop();
  await testDb.current.db
    .update(generations)
    .set({ status: "failed", lateWatchUntil: null })
    .where(inArray(generations.status, ["queued", "submitting", "running"]));
});

type Task = GenerationTask;

/** Отправка, которая висит, пока тест её не отпустит: так «копия» застревает посреди запроса к провайдеру. */
function gate(releaseAfterTest = true) {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  if (releaseAfterTest) gates.push(() => open());
  return { opened, open: () => open() };
}

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
  const config = testConfig({ generationTimeoutMs: 10 * 60_000, publicBaseUrl: "https://creator.example.com" });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: START_BALANCE });

  /** Копия сервера: свои таймеры и свой провайдер-обёртка поверх общего «Runware». */
  function copy(options: { submit?: (task: Task) => Promise<void>; register?: boolean } = {}) {
    const timers = createManualTimers(clock);
    const provider: GenerationProvider = {
      ...fake,
      submit: async (task) => {
        await options.submit?.(task);
        return fake.submit(task);
      },
    };
    const jobs = createGenerationJobs({ ...deps, provider, timers });
    if (options.register !== false) stops.push(() => jobs.stop());
    /** Сработать ближайшему таймеру этой копии и дождаться её работы. */
    const step = async () => {
      const ms = timers.fireNext();
      await jobs.idle();
      return ms;
    };
    return { jobs, timers, step };
  }

  async function launch(body: LaunchRequest = launchBody()) {
    const response = await app.request("/api/generations", jsonRequest(session.headers, body));
    expect(response.status).toBe(201);
    const json = await response.json();
    return { id: json.generation.id as string, price: body.expectedPrice };
  }
  const generation = async (id: string) => (await db.select().from(generations).where(eq(generations.id, id)))[0]!;
  const submitsOf = async (id: string) => {
    const taskId = (await generation(id)).providerTaskId;
    return fake.submitted.filter((task) => task.taskId === taskId).length;
  };
  const balance = async () =>
    (await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id)))[0]!.balance;


  return { db, clock, fake, config, session, copy, launch, generation, submitsOf, balance };
}

describe("две копии сервера на одной базе", () => {
  it("новая копия стартует, пока старая посреди отправки: задача уходит провайдеру один раз", async () => {
    const t = await setup();
    const sending = gate();
    let firstSubmit = true;
    const old = t.copy({
      submit: async () => {
        if (!firstSubmit) return;
        firstSubmit = false;
        await sending.opened;
      },
    });
    const { id, price } = await t.launch();
    old.jobs.kick();
    // Старая копия забрала задачу (submitting) и ждёт ответа провайдера.
    while ((await t.generation(id)).status !== "submitting") await new Promise((resolve) => setTimeout(resolve, 5));

    const fresh = t.copy();
    await fresh.jobs.start();
    await fresh.jobs.idle();
    expect(await t.submitsOf(id)).toBe(0);

    sending.open();
    await old.jobs.idle();
    expect(await t.submitsOf(id)).toBe(1);
    while ((await t.generation(id)).status !== "completed" && fresh.timers.pending().length > 0) await fresh.step();

    expect((await t.generation(id)).status).toBe("completed");
    expect(await t.submitsOf(id)).toBe(1);
    expect(await t.balance()).toBe(START_BALANCE - price);
  });

  it("обе копии работают и запускают генерации: каждая задача уходит провайдеру ровно один раз", async () => {
    const t = await setup();
    const slow = gate();
    // Копия A отправляет медленно, копия B — сразу. У B идёт свой опрос (фоновая генерация в работе).
    const a = t.copy({ submit: () => slow.opened });
    const b = t.copy();
    await a.jobs.start();
    await b.jobs.start();
    const background = await t.launch(launchBody({ prompt: "[fake:slow] фон", count: 1 }));
    b.jobs.kick();
    await b.jobs.idle();
    expect((await t.generation(background.id)).status).toBe("running");

    const launched = [];
    for (let i = 0; i < 3; i++) launched.push(await t.launch(launchBody({ prompt: `кот ${i}`, count: 1 })));
    a.jobs.kick();
    for (const { id } of launched) while ((await t.generation(id)).status !== "submitting") await new Promise((resolve) => setTimeout(resolve, 5));
    // Пока отправки A висят, B несколько раз опрашивает.
    for (let i = 0; i < 5; i++) await b.step();

    slow.open();
    await a.jobs.idle();
    for (let round = 0; round < 30; round++) {
      const statuses = await Promise.all(launched.map(async ({ id }) => (await t.generation(id)).status));
      if (statuses.every((status) => status === "completed")) break;
      await b.step();
    }
    for (const { id } of launched) {
      expect(await t.submitsOf(id)).toBe(1);
      expect((await t.generation(id)).status).toBe("completed");
    }
    expect(await t.submitsOf(background.id)).toBe(1);
  });

  it("копия пропала посреди отправки, провайдер задачу не получил: новая копия отправляет её один раз — после окна отправки", async () => {
    const t = await setup();
    const never = gate(false);
    // «Убитая» копия: отправка не закончится никогда, её остановку не ждём.
    const dead = t.copy({ submit: () => never.opened, register: false });
    const { id, price } = await t.launch();
    dead.jobs.kick();
    while ((await t.generation(id)).status !== "submitting") await new Promise((resolve) => setTimeout(resolve, 5));

    const fresh = t.copy();
    await fresh.jobs.start();
    await fresh.jobs.idle();
    // Сразу проверять нельзя: запрос старой копии ещё может дойти до провайдера.
    expect(t.fake.submitted).toHaveLength(0);
    expect((await t.generation(id)).status).toBe("submitting");

    while ((await t.generation(id)).status !== "completed" && fresh.timers.pending().length > 0) await fresh.step();
    expect((await t.generation(id)).status).toBe("completed");
    expect(await t.submitsOf(id)).toBe(1);
    expect(t.clock.ms() - (await t.generation(id)).submittedAt!.getTime()).toBeLessThan(10 * 60_000);
    expect(await t.balance()).toBe(START_BALANCE - price);
    expect(SUBMIT_SETTLE_MS).toBeGreaterThan(60_000);
  });

  it("сбой подготовки (uploadImage) на второй копии не закрывает работу, которую уже отправила первая копия", async () => {
    const t = await setup();
    const { id } = await t.launch();
    // Привязываем референс, чтобы taskOf вызывал adapter.uploadImage
    const refId = newId();
    const refKey = `u/${t.session.user.id}/refs/${refId}.png`;
    await saveFile(t.config, refKey, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image/png");
    await t.db.insert(references).values({ id: refId, userId: t.session.user.id, source: "upload", fileKey: refKey, mime: "image/png", bytes: 8, width: 1, height: 1, kind: "image" });
    await t.db.insert(generationReferences).values({ generationId: id, referenceId: refId, role: "reference", position: 0 });

    let releaseB!: () => void;
    let bEnteredUpload!: () => void;
    const bEntered = new Promise<void>((r) => { bEnteredUpload = r; });
    const bWait = new Promise<void>((r) => { releaseB = r; });
    let bCalledUpload = false;

    const copyA = t.copy();
    const providerB: GenerationProvider = {
      ...t.fake,
      uploadImage: async () => {
        bCalledUpload = true;
        bEnteredUpload();
        await bWait;
        throw new Error("disk read failed on copy B");
      },
    };
    const jobsB = createGenerationJobs({
      ...createTestApp(t.db, { clock: t.clock, config: t.config }).deps,
      provider: providerB,
      timers: createManualTimers(t.clock),
    });
    stops.push(() => jobsB.stop());

    // Запускаем копию B: к моменту входа в uploadImage (taskOf) генерация уже должна быть атомарно захвачена (submitting),
    // чтобы копия A не могла параллельно отправить ту же работу и получить её закрытие от сбоя копии B!
    jobsB.kick();
    await bEntered;
    expect(bCalledUpload).toBe(true);
    expect((await t.generation(id)).status).toBe("submitting");

    // Копия A не может забрать уже захваченную копией B работу и не отправляет её
    copyA.jobs.kick();
    await copyA.jobs.idle();
    expect(await t.submitsOf(id)).toBe(0);

    releaseB();
    await jobsB.idle();
    expect((await t.generation(id)).status).toBe("failed");
    expect(await t.submitsOf(id)).toBe(0);
  });
});
