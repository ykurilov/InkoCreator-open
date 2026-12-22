import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as credits from "@server/credits";
import { InsufficientCreditsError } from "@server/credits";
import { withTransaction, type Db } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import { creditLotMoves, creditLots, creditOperations, generations, results, users } from "@server/db/schema";
import { createMemoryEventBus } from "@server/events/bus";
import type { AppEvent } from "@server/events/types";
import { failGeneration } from "@server/generation/accept";
import { feedPageSchema } from "@shared/api/feed";
import { generationDetailsSchema } from "@shared/api/generations";
import { EXPIRED_CREDITS_PARTIAL_REFUND } from "@shared/failures";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Кредиты со сроком (партии): один баланс, внутри — бессрочные и партии со своим сроком.
// Списание берёт сначала партии (раньше сгорающая — первой), потом бессрочные. Возврат идёт туда, откуда списано.
// Срок наступил — остаток партии сгорает отдельной операцией expire.

const testDb = useTestDatabase();

const DAY = 24 * 3_600_000;
const START = new Date("2026-11-01T10:00:00Z");

function setup() {
  const db = testDb.current.db;
  const bus = createMemoryEventBus();
  const clock = createManualClock(START);
  return { db, bus, clock, deps: { db, bus, clock, config: testConfig() } };
}

type Deps = ReturnType<typeof setup>["deps"];

async function createGeneration(db: Db, userId: string, price: number) {
  const id = newId();
  await db.insert(generations).values({
    id,
    providerTaskId: newProviderTaskId(),
    userId,
    clientId: newId(),
    prompt: "кот",
    modelId: "gpt-image-2.5-flare",
    params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 },
    count: 1,
    pricePerImage: price,
    priceTotal: price,
    priceVersion: "test",
    deadlineAt: new Date(START.getTime() + 60 * DAY),
  });
  return id;
}

async function grantTo(deps: Deps, userId: string, amount: number, expiresInDays?: number) {
  const admin = (await loginAs(deps.db, { role: "admin" })).user;
  return credits.grant(deps, {
    userId,
    amount,
    actorId: admin.id,
    reason: null,
    clientId: newId(),
    expiresAt: expiresInDays === undefined ? undefined : new Date(deps.clock.now().getTime() + expiresInDays * DAY),
  });
}

const chargeFor = (deps: Deps, userId: string, generationId: string, amount: number) =>
  withTransaction(deps.db, (tx) => credits.charge(deps, tx, { userId, generationId, amount }));

const refundFor = (deps: Deps, userId: string, generationId: string, amount: number, variantIndex = 0) =>
  withTransaction(deps.db, (tx) => credits.refund(deps, tx, { userId, generationId, variantIndex, amount, reason: "timeout" }));

async function userRow(db: Db, userId: string) {
  const [row] = await db.select({ balance: users.balance, expiring: users.expiringBalance }).from(users).where(eq(users.id, userId));
  return row!;
}

const lotsOf = (db: Db, userId: string) =>
  db.select().from(creditLots).where(eq(creditLots.userId, userId)).orderBy(asc(creditLots.expiresAt));

describe("начисление со сроком", () => {
  it("создаёт партию, пишет операцию с партией и показывает срок ближайших кредитов", async () => {
    const { db, deps, clock } = setup();
    const { user } = await loginAs(db, { balance: 20 });

    const { operation, balance } = await grantTo(deps, user.id, 100, 7);

    expect(balance).toBe(120);
    const [lot] = await lotsOf(db, user.id);
    expect(lot).toMatchObject({ credits: 100, remaining: 100, closedAt: null });
    expect(lot!.expiresAt.getTime()).toBe(clock.ms() + 7 * DAY);
    expect(operation).toMatchObject({ kind: "grant", amount: 100, expiringAmount: 100, creditLotId: lot!.id, balanceAfter: 120 });
    expect(await userRow(db, user.id)).toEqual({ balance: 120, expiring: 100 });
    expect(await credits.walletOf(deps, user.id)).toEqual({
      balance: 120,
      expiring: { amount: 100, expiresAt: new Date(clock.ms() + 7 * DAY).toISOString() },
    });
  });

  it("без срока партии нет: кредиты бессрочные", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db);
    const { operation } = await grantTo(deps, user.id, 40);
    expect(operation).toMatchObject({ expiringAmount: 0, creditLotId: null });
    expect(await lotsOf(db, user.id)).toEqual([]);
    expect(await credits.walletOf(deps, user.id)).toEqual({ balance: 40, expiring: { amount: 0, expiresAt: null } });
  });

  it("срок в прошлом — ошибка, ничего не записано", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db);
    await expect(grantTo(deps, user.id, 10, -1)).rejects.toMatchObject({ status: 422 });
    expect(await userRow(db, user.id)).toEqual({ balance: 0, expiring: 0 });
    expect(await lotsOf(db, user.id)).toEqual([]);
  });

  it("повтор с тем же clientId не создаёт вторую партию", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db);
    const admin = (await loginAs(db, { role: "admin" })).user;
    const input = { userId: user.id, amount: 30, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(START.getTime() + DAY) };
    await credits.grant(deps, input);
    const again = await credits.grant(deps, input);
    expect(again.repeated).toBe(true);
    expect(await lotsOf(db, user.id)).toHaveLength(1);
    expect(await userRow(db, user.id)).toEqual({ balance: 30, expiring: 30 });
  });
});

describe("списание", () => {
  it("сначала партии (раньше сгорающая — первой), потом бессрочные; движения по партиям записаны", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db, { balance: 50 });
    await grantTo(deps, user.id, 30, 10);
    await grantTo(deps, user.id, 20, 3);
    const generationId = await createGeneration(db, user.id, 60);

    await chargeFor(deps, user.id, generationId, 60);

    const [soon, later] = await lotsOf(db, user.id);
    expect(soon).toMatchObject({ credits: 20, remaining: 0, closedAt: null });
    expect(later).toMatchObject({ credits: 30, remaining: 0 });
    // 60 = 20 (ближняя партия) + 30 (дальняя) + 10 бессрочных.
    expect(await userRow(db, user.id)).toEqual({ balance: 40, expiring: 0 });
    const [operation] = await db.select().from(creditOperations).where(eq(creditOperations.generationId, generationId));
    expect(operation).toMatchObject({ kind: "charge", amount: -60, expiringAmount: -50, creditLotId: null });
    const moves = await db.select().from(creditLotMoves).where(eq(creditLotMoves.operationId, operation!.id));
    expect(moves.map((m) => [m.lotId, m.amount]).sort()).toEqual(
      [
        [soon!.id, -20],
        [later!.id, -30],
      ].sort(),
    );
  });

  it("мало бессрочных — хватает партий; всего не хватает — ошибка и ничего не меняется", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db, { balance: 0 });
    await grantTo(deps, user.id, 25, 5);
    const generationId = await createGeneration(db, user.id, 30);

    await expect(chargeFor(deps, user.id, generationId, 30)).rejects.toBeInstanceOf(InsufficientCreditsError);
    expect(await userRow(db, user.id)).toEqual({ balance: 25, expiring: 25 });
    expect((await lotsOf(db, user.id))[0]).toMatchObject({ remaining: 25 });

    const cheap = await createGeneration(db, user.id, 25);
    await chargeFor(deps, user.id, cheap, 25);
    expect(await userRow(db, user.id)).toEqual({ balance: 0, expiring: 0 });
  });
});

describe("возврат", () => {
  it("возвращается туда, откуда списано: бессрочные — в бессрочные, партии — в те же партии", async () => {
    const { db, deps } = setup();
    const { user } = await loginAs(db, { balance: 50 });
    await grantTo(deps, user.id, 30, 10);
    const generationId = await createGeneration(db, user.id, 60);
    await chargeFor(deps, user.id, generationId, 60); // 30 из партии + 30 бессрочных
    expect(await userRow(db, user.id)).toEqual({ balance: 20, expiring: 0 });

    const first = await refundFor(deps, user.id, generationId, 40, 0);

    // Откат с конца: сначала бессрочные (30), потом партия (10).
    expect(first).toEqual({ balance: 60, refunded: 40 });
    expect(await userRow(db, user.id)).toEqual({ balance: 60, expiring: 10 });
    expect((await lotsOf(db, user.id))[0]).toMatchObject({ remaining: 10 });
    const [operation] = await db.select().from(creditOperations).where(and(eq(creditOperations.generationId, generationId), eq(creditOperations.kind, "refund")));
    expect(operation).toMatchObject({ amount: 40, expiringAmount: 10 });
  });

  it("партия уже сгорела — её часть не возвращается", async () => {
    const { db, deps, clock } = setup();
    const { user } = await loginAs(db, { balance: 0 });
    await grantTo(deps, user.id, 30, 1);
    const generationId = await createGeneration(db, user.id, 30);
    await chargeFor(deps, user.id, generationId, 30);

    clock.advance(2 * DAY);
    const result = await refundFor(deps, user.id, generationId, 30);

    expect(result).toEqual({ balance: 0, refunded: 0 });
    expect(await userRow(db, user.id)).toEqual({ balance: 0, expiring: 0 });
    expect(await db.select().from(creditOperations).where(and(eq(creditOperations.generationId, generationId), eq(creditOperations.kind, "refund")))).toEqual([]);
  });
});

describe("сгорание", () => {
  it("срок наступил — остаток партии сгорает отдельной операцией, партия закрыта, событие expire", async () => {
    const { db, bus, deps, clock } = setup();
    const { user } = await loginAs(db, { balance: 10 });
    const events: AppEvent[] = [];
    bus.subscribe(user.id, (event) => events.push(event));
    await grantTo(deps, user.id, 40, 2);
    events.length = 0;

    clock.advance(2 * DAY + 1);
    const wallet = await credits.walletOf(deps, user.id);

    expect(wallet).toEqual({ balance: 10, expiring: { amount: 0, expiresAt: null } });
    expect(await userRow(db, user.id)).toEqual({ balance: 10, expiring: 0 });
    const [lot] = await lotsOf(db, user.id);
    expect(lot).toMatchObject({ remaining: 0 });
    expect(lot!.closedAt).not.toBeNull();
    const [burn] = await db.select().from(creditOperations).where(eq(creditOperations.kind, "expire"));
    expect(burn).toMatchObject({ amount: -40, expiringAmount: -40, creditLotId: lot!.id, balanceAfter: 10 });
    expect(events).toEqual([{ type: "balance", data: { balance: 10, reason: "expire", expiring: { amount: 0, expiresAt: null } } }]);
  });

  it("сгоревшие кредиты не тратятся: нехватку считают уже без них", async () => {
    const { db, deps, clock } = setup();
    const { user } = await loginAs(db, { balance: 5 });
    await grantTo(deps, user.id, 50, 1);
    const generationId = await createGeneration(db, user.id, 20);

    clock.advance(2 * DAY);

    await expect(chargeFor(deps, user.id, generationId, 20)).rejects.toMatchObject({ balance: 5, price: 20 });
    // Отказанное списание откатывается целиком; партия сгорает при следующем взгляде на кошелёк.
    expect(await credits.walletOf(deps, user.id)).toEqual({ balance: 5, expiring: { amount: 0, expiresAt: null } });
  });

  it("сгорает только партия со сроком, остальные остаются; ближайший срок — у следующей", async () => {
    const { db, deps, clock } = setup();
    const { user } = await loginAs(db);
    await grantTo(deps, user.id, 10, 1);
    await grantTo(deps, user.id, 20, 5);

    clock.advance(2 * DAY);
    const wallet = await credits.walletOf(deps, user.id);

    expect(wallet).toEqual({ balance: 20, expiring: { amount: 20, expiresAt: new Date(START.getTime() + 5 * DAY).toISOString() } });
  });
});

describe("GET /api/balance", () => {
  it("отдаёт баланс и ближайший срок кредитов со сроком", async () => {
    const { db } = setup();
    const { app, deps } = createTestApp(db);
    const session = await loginAs(db, { balance: 15 });
    const expiresAt = new Date(Date.now() + 3 * DAY);
    const admin = (await loginAs(db, { role: "admin" })).user;
    await credits.grant(deps, { userId: session.user.id, amount: 85, actorId: admin.id, reason: null, clientId: newId(), expiresAt });

    const response = await app.request("/api/balance", { headers: session.headers });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ balance: 100, expiring: { amount: 85, expiresAt: expiresAt.toISOString() } });
    expect((await app.request("/api/balance")).status).toBe(401);
  });

  it("возврат 0 из сгоревшей партии кредитов: карточка, GET /api/generations/:id и SSE честно сообщают об истечении партии вместо «кредиты вернулись»", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(START);
    const { app, deps } = createTestApp(db, { clock, config: testConfig() });
    const admin = (await loginAs(db, { role: "admin" })).user;

    // 1. Клиент платит только из срочной партии, партия сгорает до отказа генерации → возврат 0
    const expiringUser = await loginAs(db, { balance: 0 });
    await credits.grant(deps, {
      userId: expiringUser.user.id,
      amount: 100,
      actorId: admin.id,
      reason: "пробные",
      clientId: newId(),
      expiresAt: new Date(START.getTime() + DAY),
    });
    const body1 = launchBody({ count: 1 });
    const launch1 = await app.request("/api/generations", jsonRequest(expiringUser.headers, body1));
    expect(launch1.status).toBe(201);
    const gen1Id = (await launch1.json()).generation.id as string;

    // Партия истекла, пока генерация шла
    clock.advance(2 * DAY);
    const events1: AppEvent[] = [];
    const unsub1 = deps.bus.subscribe(expiringUser.user.id, (event) => events1.push(event));
    try {
      await failGeneration(deps, gen1Id, "provider_unavailable", "upstream error");
    } finally {
      unsub1();
    }

    const details1 = generationDetailsSchema.parse(await (await app.request(`/api/generations/${gen1Id}`, { headers: expiringUser.headers })).json());
    expect(details1.refunded).toBe(0);
    expect(details1.error?.message).not.toMatch(/кредиты вернулись/i);
    expect(details1.error?.message).toMatch(/срок партии кредитов.*истёк|не возвращаются/i);
    expect(details1.results[0]?.failure?.message).not.toMatch(/кредиты вернулись/i);
    expect(details1.results[0]?.failure?.message).toMatch(/срок партии кредитов.*истёк|не возвращаются/i);

    const feed1 = feedPageSchema.parse(await (await app.request("/api/feed", { headers: expiringUser.headers })).json());
    const card1 = feed1.items.find((i) => i.generationId === gen1Id);
    expect(card1?.failure?.message).not.toMatch(/кредиты вернулись/i);
    expect(card1?.failure?.message).toMatch(/срок партии кредитов.*истёк|не возвращаются/i);

    const genEvent1 = events1.find((e): e is Extract<AppEvent, { type: "generation" }> => e.type === "generation" && e.data.id === gen1Id);
    expect(genEvent1?.data.refunded).toBe(0);
    expect(genEvent1?.data.error?.message).not.toMatch(/кредиты вернулись/i);
    expect(genEvent1?.data.error?.message).toMatch(/срок партии кредитов.*истёк|не возвращаются/i);

    // 2. Обычный клиент с бессрочными кредитами: возврат > 0 → прежний текст «кредиты вернулись» сохранён
    const normalUser = await loginAs(db, { balance: 100 });
    const body2 = launchBody({ count: 1 });
    const launch2 = await app.request("/api/generations", jsonRequest(normalUser.headers, body2));
    expect(launch2.status).toBe(201);
    const gen2Id = (await launch2.json()).generation.id as string;
    await failGeneration(deps, gen2Id, "provider_unavailable", "upstream error");

    const details2 = generationDetailsSchema.parse(await (await app.request(`/api/generations/${gen2Id}`, { headers: normalUser.headers })).json());
    expect(details2.refunded).toBe(body2.expectedPrice);
    expect(details2.error?.message).toBe("Сервис временно недоступен, кредиты вернулись");
    expect(details2.results[0]?.failure?.message).toBe("Сервис временно недоступен, кредиты вернулись");
  });

  it("частичное сгорание кредитов при возврате (часть вернулась бессрочными, часть срочных сгорела): GET /api/generations/:id и SSE показывают предупреждение о сгоревших кредитах", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(START);
    const { app, deps } = createTestApp(db, { clock, config: testConfig() });
    const admin = (await loginAs(db, { role: "admin" })).user;

    const body = launchBody({ count: 1 });
    const totalPrice = body.expectedPrice;
    const expiringPart = Math.max(1, Math.floor(totalPrice / 3));
    const permanentPart = totalPrice - expiringPart;
    expect(permanentPart).toBeGreaterThan(0);

    const mixedUser = await loginAs(db, { balance: permanentPart });
    await credits.grant(deps, {
      userId: mixedUser.user.id,
      amount: expiringPart,
      actorId: admin.id,
      reason: "срочные",
      clientId: newId(),
      expiresAt: new Date(START.getTime() + DAY),
    });

    const launchRes = await app.request("/api/generations", jsonRequest(mixedUser.headers, body));
    expect(launchRes.status).toBe(201);
    const genId = (await launchRes.json()).generation.id as string;

    // Срочная часть сгорает до отказа генерации → возвращается только бессрочная часть (permanentPart > 0, но < totalPrice)
    clock.advance(2 * DAY);
    const events: AppEvent[] = [];
    const unsub = deps.bus.subscribe(mixedUser.user.id, (event) => events.push(event));
    try {
      await failGeneration(deps, genId, "provider_unavailable", "upstream error");
    } finally {
      unsub();
    }

    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${genId}`, { headers: mixedUser.headers })).json());
    const expectedPartial = `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`;
    expect(details.refunded).toBe(permanentPart);
    expect(details.error?.message).toBe(expectedPartial);
    expect(details.results[0]?.failure?.message).toBe(expectedPartial);

    const feed = feedPageSchema.parse(await (await app.request("/api/feed", { headers: mixedUser.headers })).json());
    const card = feed.items.find((i) => i.generationId === genId);
    expect(card?.failure?.message).toBe(expectedPartial);

    const genEvent = events.find((e): e is Extract<AppEvent, { type: "generation" }> => e.type === "generation" && e.data.id === genId);
    expect(genEvent?.data.refunded).toBe(permanentPart);
    expect(genEvent?.data.error?.message).toBe(expectedPartial);
  });

  it("Audit9 F5: повтор подтверждённого начисления с тем же clientId после истечения expiresAt возвращает repeated: true", async () => {
    const { db, deps, clock } = setup();
    const { user } = await loginAs(db);
    const admin = (await loginAs(db, { role: "admin" })).user;
    const expiresAt = new Date(clock.ms() + 60_000);
    const input = { userId: user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId(), expiresAt };
    const first = await credits.grant(deps, input);
    expect(first.repeated).toBeUndefined();

    // Сдвигаем часы за срок истечения партии и повторяем запрос с тем же clientId
    clock.advance(120_000);
    const repeated = await credits.grant(deps, input);
    expect(repeated.repeated).toBe(true);
    expect(repeated.operation.id).toBe(first.operation.id);
    expect(await lotsOf(db, user.id)).toHaveLength(1);
  });
});
