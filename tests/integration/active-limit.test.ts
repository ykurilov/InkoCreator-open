import { eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { withTransaction } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import { creditOperations, generations, providerTasks, results, users } from "@server/db/schema";
import { acceptProviderEvents, failGeneration } from "@server/generation/accept";
import { assertRoomForWorks, lockActiveWorks } from "@server/generation/active-limit";
import * as generationIndex from "@server/generation/index";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Сколько картинок и видео у одного человека одновременно в работе (MAX_ACTIVE_WORKS): студия — не API для перепродажи.
// Считается по базе, общий для всех путей запуска; запуск сверх лимита отклоняется целиком и ничего не стоит.

const testDb = useTestDatabase();

async function setup(options: { maxActiveWorks?: number; balance?: number } = {}) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const config = testConfig({ maxActiveWorks: options.maxActiveWorks ?? 8 });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: options.balance ?? 100_000 });
  const post = (body: unknown) => app.request("/api/generations", jsonRequest(session.headers, body));

  async function launch(count: number) {
    const response = await post(launchBody({ count }));
    expect(response.status).toBe(201);
    return (await response.json()) as { generation: { id: string }; results: { id: string }[] };
  }

  const balance = async () => (await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id)))[0]!.balance;
  const generationCount = async () => (await db.select().from(generations).where(eq(generations.userId, session.user.id))).length;
  const pendingCount = async () =>
    (await db.select().from(results).where(eq(results.userId, session.user.id))).filter((row) => row.status === "pending").length;

  /** Провайдер отдал один вариант генерации. */
  async function deliverOne(generationId: string) {
    const [generation] = await db.update(generations).set({ status: "running" }).where(eq(generations.id, generationId)).returning();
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
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#3a6" } }).png().toBuffer();
    await acceptProviderEvents(deps, [
      { kind: "image", taskId: generation!.providerTaskId, imageId: crypto.randomUUID(), url: `data:image/png;base64,${png.toString("base64")}`, costUsd: 0.01 },
    ]);
  }

  return { db, app, deps, clock, session, post, launch, balance, generationCount, pendingCount, deliverOne };
}

describe("лимит работ одновременно", () => {
  it("8 в работе — следующий запуск 429 active_limit: понятный текст, ничего не создано и не списано", async () => {
    const env = await setup();
    await env.launch(4);
    await env.launch(4);
    const before = { balance: await env.balance(), generations: await env.generationCount() };

    const response = await env.post(launchBody({ count: 1 }));
    expect(response.status).toBe(429);
    const json = await response.json();
    expect(json).toMatchObject({ error: "active_limit", active: 8, limit: 8 });
    expect(json.message).toMatch(/8 из 8/);
    expect(json.message).toMatch(/когда .*готов/);

    expect(await env.balance()).toBe(before.balance);
    expect(await env.generationCount()).toBe(before.generations);
    const charges = await env.db.select().from(creditOperations).where(eq(creditOperations.userId, env.session.user.id));
    expect(charges).toHaveLength(2);
  });

  it("у границы: 6 в работе — запуск на 4 отклонён целиком и называет, сколько можно; на 2 проходит", async () => {
    const env = await setup();
    await env.launch(4);
    await env.launch(2);

    const tooMany = await env.post(launchBody({ count: 4 }));
    expect(tooMany.status).toBe(429);
    const json = await tooMany.json();
    expect(json).toMatchObject({ error: "active_limit", active: 6, limit: 8 });
    expect(json.message).toMatch(/ещё 2/);
    expect(await env.pendingCount()).toBe(6);

    await env.launch(2);
    expect(await env.pendingCount()).toBe(8);
  });

  it("гонка: одновременные запуски не проходят вместе сверх лимита", async () => {
    const env = await setup();
    const responses = await Promise.all(Array.from({ length: 4 }, () => env.post(launchBody({ count: 3 }))));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 201, 429, 429]);
    expect(await env.pendingCount()).toBe(6);
  });

  it("повтор уже принятого запуска (тот же clientId) при полном лимите отдаёт ту же генерацию, а не отказ", async () => {
    const env = await setup();
    await env.launch(4);
    const body = launchBody({ count: 4 });
    expect((await env.post(body)).status).toBe(201);
    const again = await env.post(body);
    expect(again.status).toBe(200);
  });

  it("готовая работа освобождает место", async () => {
    const env = await setup();
    const first = await env.launch(4);
    await env.launch(4);
    expect((await env.post(launchBody({ count: 1 }))).status).toBe(429);

    await env.deliverOne(first.generation.id);
    await env.launch(1);
    expect((await env.post(launchBody({ count: 1 }))).status).toBe(429);
  });

  it("упавшая генерация освобождает все свои места", async () => {
    const env = await setup();
    const first = await env.launch(4);
    await env.launch(4);
    await failGeneration(env.deps, first.generation.id, "provider_unavailable", "сбой");
    await env.launch(4);
  });

  it("работа с истёкшим сроком места не занимает, даже пока проход сроков её ещё не закрыл", async () => {
    const env = await setup();
    await env.launch(4);
    await env.launch(4);
    env.clock.advance(env.deps.config.generationTimeoutMs + 1000);
    await env.launch(4);
  });

  it("число — настройка сервера", async () => {
    const env = await setup({ maxActiveWorks: 2 });
    await env.launch(2);
    const response = await env.post(launchBody({ count: 1 }));
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "active_limit", active: 2, limit: 2 });
  });

  it("платные local-работы (priceTotal > 0) учитываются в лимите, а бесплатные local-правки (priceTotal = 0) — нет", async () => {
    const env = await setup({ maxActiveWorks: 2 });
    const now = env.clock.now();
    const deadlineAt = new Date(now.getTime() + 60_000);

    // Создаём 2 бесплатные правки (provider='local', priceTotal=0) — лимит не занимают
    for (let i = 0; i < 2; i++) {
      const genId = newId();
      await env.db.insert(generations).values({
        id: genId,
        providerTaskId: newProviderTaskId(),
        provider: "local",
        userId: env.session.user.id,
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
        deadlineAt,
      });
      await env.db.insert(results).values({
        id: newId(),
        generationId: genId,
        userId: env.session.user.id,
        variantIndex: 0,
        kind: "image",
        status: "pending",
        width: 512,
        height: 512,
        createdAt: now,
      });
    }

    // Создаём 2 платные local-работы (provider='local', priceTotal > 0) — занимают весь лимит (2 из 2)
    for (let i = 0; i < 2; i++) {
      const genId = newId();
      await env.db.insert(generations).values({
        id: genId,
        providerTaskId: newProviderTaskId(),
        provider: "local",
        userId: env.session.user.id,
        clientId: newId(),
        prompt: "Без фона",
        modelId: "background-removal",
        params: { resolution: "1K", aspect: "1:1", width: 512, height: 512, background: "transparent" },
        count: 1,
        pricePerImage: 30,
        priceTotal: 30,
        priceVersion: "test",
        status: "running",
        submittedAt: now,
        deadlineAt,
      });
      await env.db.insert(results).values({
        id: newId(),
        generationId: genId,
        userId: env.session.user.id,
        variantIndex: 0,
        kind: "image",
        status: "pending",
        width: 512,
        height: 512,
        createdAt: now,
      });
    }

    // Обычный запуск должен получить 429 active_limit (active: 2, limit: 2)
    const blocked = await env.post(launchBody({ count: 1 }));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: "active_limit", active: 2, limit: 2 });

    // Прямой вызов lockActiveWorks + assertRoomForWorks (как будет делать background-removal) также отказывает
    expect(typeof generationIndex.lockActiveWorks).toBe("function");
    expect(typeof generationIndex.assertRoomForWorks).toBe("function");
    await expect(
      withTransaction(env.db, async (tx) => {
        await lockActiveWorks(tx, env.session.user.id);
        await assertRoomForWorks(env.deps, tx, env.session.user.id, 1);
      }),
    ).rejects.toMatchObject({ status: 429, code: "active_limit", active: 2, limit: 2 });
  });
});
