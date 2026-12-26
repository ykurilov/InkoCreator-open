import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as credits from "@server/credits";
import { withTransaction } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import { expiredRefundLoss } from "@server/generation/accept";
import { generations, results } from "@server/db/schema";
import { EXPIRED_CREDITS_NO_REFUND, EXPIRED_CREDITS_PARTIAL_REFUND } from "@shared/failures";
import { systemClock } from "@server/deps";
import { createMemoryEventBus } from "@server/events/bus";
import { createManualClock } from "../helpers/timers";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function history(app: ReturnType<typeof createTestApp>["app"], headers: HeadersInit, query = "") {
  const response = await app.request(`/api/credits/history${query}`, { headers });
  return { status: response.status, body: await response.json() };
}

describe("GET /api/credits/history", () => {
  it("отдаёт только свои операции, порциями от новых к старым, с русскими названиями", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock: systemClock };
    const admin = (await loginAs(db, { role: "admin" })).user;
    const me = await loginAs(db, { balance: 0 });
    const other = await loginAs(db, { balance: 0 });

    await credits.grant(deps, { userId: me.user.id, amount: 100, actorId: admin.id, reason: "внутренний комментарий", clientId: newId() });
    await credits.grant(deps, { userId: other.user.id, amount: 777, actorId: admin.id, reason: null, clientId: newId() });
    const generationId = newId();
    await db.insert(generations).values({
      id: generationId, providerTaskId: newProviderTaskId(), userId: me.user.id, clientId: newId(), prompt: "кот",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1k", aspect: "1:1", width: 1024, height: 1024 }, count: 1,
      pricePerImage: 10, priceTotal: 10, priceVersion: "test", deadlineAt: new Date(Date.now() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: me.user.id, generationId, amount: 10 }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: me.user.id, generationId, variantIndex: 0, amount: 10, reason: "timeout" }));

    const first = await history(app, me.headers, "?limit=2");
    expect(first.status).toBe(200);
    expect(first.body.items.map((i: { title: string; amount: number }) => [i.title, i.amount])).toEqual([
      ["Возврат за неудачную генерацию", 10],
      ["Генерация картинки", -10],
    ]);
    expect(first.body.items[0].note).toBe("Генерация не уложилась в срок");
    expect(first.body.nextCursor).not.toBeNull();

    const second = await history(app, me.headers, `?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0]).toMatchObject({ title: "Начисление от студии", amount: 100, note: "внутренний комментарий" });
    expect(second.body.nextCursor).toBeNull();
    // Чужая операция (777) не попала в мою историю: сверяем суммы, а не всю строку — в случайных id бывает «777».
    expect([...first.body.items, ...second.body.items].map((i: { amount: number }) => i.amount)).not.toContain(777);

    const theirs = await history(app, other.headers);
    expect(theirs.body.items.map((i: { amount: number }) => i.amount)).toEqual([777]);
  });

  it("чужой курсор не открывает чужие операции; без входа — 401; кривой курсор — 4xx", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock: systemClock };
    const admin = (await loginAs(db, { role: "admin" })).user;
    const me = await loginAs(db, { balance: 0 });
    const other = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: other.user.id, amount: 5, actorId: admin.id, reason: null, clientId: newId() });
    await credits.grant(deps, { userId: me.user.id, amount: 1, actorId: admin.id, reason: null, clientId: newId() });
    const otherPage = await history(app, other.headers);

    const viaForeignCursor = await history(app, me.headers, `?cursor=${otherPage.body.items[0].id}`);
    expect(viaForeignCursor.body.items.map((i: { amount: number }) => i.amount)).not.toContain(5);
    expect((await app.request("/api/credits/history")).status).toBe(401);
    expect((await app.request("/api/credits/history?cursor=abc", { headers: me.headers })).status).toBeGreaterThanOrEqual(400);
  });

  it("кредиты со сроком: начисление с пометкой, сгорание — отдельной строкой", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;
    const me = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: me.user.id, amount: 50, actorId: admin.id, reason: "комментарий", clientId: newId(), expiresAt: new Date(clock.ms() + 86_400_000) });
    await credits.grant(deps, { userId: me.user.id, amount: 25, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 86_400_000) });
    await credits.grant(deps, { userId: me.user.id, amount: 10, actorId: admin.id, reason: null, clientId: newId() });
    await credits.debit(deps, { userId: me.user.id, amount: 5, actorId: admin.id, reason: "возврат дубля", clientId: newId() });
    await credits.debit(deps, { userId: me.user.id, amount: 2, actorId: admin.id, reason: null, clientId: newId() });
    expect((await history(app, me.headers)).body.items.map((i: { title: string; note: string | null }) => [i.title, i.note])).toEqual([
      ["Списание администратором", null],
      ["Списание администратором", "возврат дубля"],
      ["Начисление от студии", null],
      ["Начисление от студии", "Кредиты со сроком"],
      ["Начисление от студии", "комментарий · Кредиты со сроком"],
    ]);

    clock.advance(2 * 86_400_000);
    await credits.walletOf(deps, me.user.id);
    expect((await history(app, me.headers)).body.items.map((i: { title: string; amount: number }) => [i.title, i.amount])).toEqual([
      ["Сгорели кредиты со сроком", -25],
      ["Сгорели кредиты со сроком", -43],
      ["Списание администратором", -2],
      ["Списание администратором", -5],
      ["Начисление от студии", 10],
      ["Начисление от студии", 25],
      ["Начисление от студии", 50],
    ]);
  });

  it("F11: история операций при полном возврате, частичном возврате со сгоревшей частью и нулевом возврате", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;

    // 1. Полный возврат (обычные кредиты)
    const fullUser = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: fullUser.user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId() });
    const fullGenId = newId();
    await db.insert(generations).values({
      id: fullGenId, providerTaskId: newProviderTaskId(), userId: fullUser.user.id, clientId: newId(), prompt: "полный",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 1,
      pricePerImage: 40, priceTotal: 40, priceVersion: "test", deadlineAt: new Date(clock.ms() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: fullUser.user.id, generationId: fullGenId, amount: 40 }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: fullUser.user.id, generationId: fullGenId, variantIndex: 0, amount: 40, reason: "provider_unavailable" }));
    const fullHist = await history(app, fullUser.headers);
    expect(fullHist.body.items[0]).toMatchObject({
      title: "Возврат за неудачную генерацию",
      amount: 40,
      note: "Сервис временно недоступен, кредиты вернулись",
    });

    // 2. Частичный возврат: 20 срочных + 20 обычных = 40 списано; срочные сгорели до возврата → вернулось 20
    const partialUser = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: partialUser.user.id, amount: 20, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    await credits.grant(deps, { userId: partialUser.user.id, amount: 20, actorId: admin.id, reason: null, clientId: newId() });
    const partialGenId = newId();
    await db.insert(generations).values({
      id: partialGenId, providerTaskId: newProviderTaskId(), userId: partialUser.user.id, clientId: newId(), prompt: "частичный",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 1,
      pricePerImage: 40, priceTotal: 40, priceVersion: "test", deadlineAt: new Date(clock.ms() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: partialUser.user.id, generationId: partialGenId, amount: 40 }));
    clock.advance(20_000);
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: partialUser.user.id, generationId: partialGenId, variantIndex: 0, amount: 40, reason: "provider_unavailable" }));

    const partialHist = await history(app, partialUser.headers);
    expect(partialHist.body.items[0]).toMatchObject({
      title: "Возврат за неудачную генерацию",
      amount: 20,
      note: `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    });
    const adminOps = await credits.listOperations(db, partialUser.user.id, { limit: 10 });
    expect(adminOps.items[0]?.reason).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);

    // 3. Нулевой возврат: всё списанное было из сгоревшей партии
    const zeroUser = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: zeroUser.user.id, amount: 40, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    const zeroGenId = newId();
    await db.insert(generations).values({
      id: zeroGenId, providerTaskId: newProviderTaskId(), userId: zeroUser.user.id, clientId: newId(), prompt: "нулевой",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 1,
      pricePerImage: 40, priceTotal: 40, priceVersion: "test", deadlineAt: new Date(clock.ms() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: zeroUser.user.id, generationId: zeroGenId, amount: 40 }));
    clock.advance(20_000);
    const zeroRes = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: zeroUser.user.id, generationId: zeroGenId, variantIndex: 0, amount: 40, reason: "provider_unavailable" }));
    expect(zeroRes?.refunded).toBe(0);
    // При нулевом возврате строка возврата не создаётся и баланс остаётся нулевым
    const zeroHist = await history(app, zeroUser.headers);
    expect(zeroHist.body.items.map((i: { title: string; amount: number }) => [i.title, i.amount])).toEqual([
      ["Генерация картинки", -40],
      ["Начисление от студии", 40],
    ]);
  });

  it("Audit8 F5 + F11: count=2 без results с возвратом pricePerImage помечается partialExpired; 100% сгоревшие кредиты при failed дают пояснение в истории", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;

    // 1. F5: count=2, без строк results, pricePerImage=50, priceTotal=100; 50 срочных + 50 обычных; срочные сгорели → вернулось 50
    const userMulti = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: userMulti.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    await credits.grant(deps, { userId: userMulti.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId() });
    const multiGenId = newId();
    await db.insert(generations).values({
      id: multiGenId, providerTaskId: newProviderTaskId(), userId: userMulti.user.id, clientId: newId(), prompt: "два варианта без results",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "failed", errorCode: "timeout",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: userMulti.user.id, generationId: multiGenId, amount: 100 }));
    clock.advance(20_000);
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userMulti.user.id, generationId: multiGenId, variantIndex: 0, amount: 100, reason: "timeout" }));

    const multiHist = await history(app, userMulti.headers);
    expect(multiHist.body.items[0]).toMatchObject({
      title: "Возврат за неудачную генерацию",
      amount: 50,
      note: "Генерация не уложилась в срок",
    });
    expect(multiHist.body.items[1]).toMatchObject({
      title: "Генерация картинки",
      amount: -100,
      note: `Генерация не уложилась в срок. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    });
    const multiAdminOps = await credits.listOperations(db, userMulti.user.id, { limit: 10 });
    expect(multiAdminOps.items[0]?.reason).toBe("Генерация не уложилась в срок");
    expect(multiAdminOps.items[1]?.reason).toBe(`Генерация не уложилась в срок. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);

    // 2. F11: 100% оплачено срочными кредитами, которые целиком сгорели до отказа (0 строк refund)
    const userAllExpired = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: userAllExpired.user.id, amount: 40, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    const expiredGenId = newId();
    await db.insert(generations).values({
      id: expiredGenId, providerTaskId: newProviderTaskId(), userId: userAllExpired.user.id, clientId: newId(), prompt: "всё сгорело",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 1,
      pricePerImage: 40, priceTotal: 40, priceVersion: "test", status: "failed", errorCode: "provider_unavailable",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: userAllExpired.user.id, generationId: expiredGenId, amount: 40 }));
    clock.advance(20_000);
    const zeroRefund = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userAllExpired.user.id, generationId: expiredGenId, variantIndex: 0, amount: 40, reason: "provider_unavailable" }));
    expect(zeroRefund?.refunded).toBe(0);

    const expiredHist = await history(app, userAllExpired.headers);
    expect(expiredHist.body.items[0]).toMatchObject({
      title: "Генерация картинки",
      amount: -40,
      note: `Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`,
    });
    const expiredAdminOps = await credits.listOperations(db, userAllExpired.user.id, { limit: 10 });
    expect(expiredAdminOps.items[0]?.reason).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`);
  });

  it("Audit9 F3 + F4: полные возвраты после purge не получают ложный partialExpired, а частичные/нулевые потери в multi-variant и partial отображаются честно", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;

    // 1. 2 упавших варианта, оба полностью вернулись → удаляем все results (purge) → НЕ показывает partialExpired
    const user1 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: user1.user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 60_000) });
    const gen1 = newId();
    await db.insert(generations).values({
      id: gen1, providerTaskId: newProviderTaskId(), userId: user1.user.id, clientId: newId(), prompt: "2 упавших",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "failed", errorCode: "timeout",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: gen1, userId: user1.user.id, kind: "image", variantIndex: 0, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
      { id: newId(), generationId: gen1, userId: user1.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user1.user.id, generationId: gen1, amount: 100 }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user1.user.id, generationId: gen1, variantIndex: 0, amount: 50, reason: "timeout" }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user1.user.id, generationId: gen1, variantIndex: 1, amount: 50, reason: "timeout" }));
    await db.delete(results).where(eq(results.generationId, gen1));

    const hist1 = await history(app, user1.headers);
    const refunds1 = hist1.body.items.filter((i: { title: string }) => i.title === "Возврат за неудачную генерацию");
    expect(refunds1).toHaveLength(2);
    for (const r of refunds1) {
      expect(r.note).toBe("Генерация не уложилась в срок");
      expect(r.note).not.toContain(EXPIRED_CREDITS_PARTIAL_REFUND);
    }

    // 2. partial (2 готовых + 1 упал и вернулся полностью) → удаляем все results (purge) → НЕ показывает partialExpired
    const user2 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: user2.user.id, amount: 150, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 60_000) });
    const gen2 = newId();
    await db.insert(generations).values({
      id: gen2, providerTaskId: newProviderTaskId(), userId: user2.user.id, clientId: newId(), prompt: "partial purge",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 3,
      pricePerImage: 50, priceTotal: 150, priceVersion: "test", status: "partial", errorCode: "timeout",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: gen2, userId: user2.user.id, kind: "image", variantIndex: 0, status: "ready", width: 1024, height: 1024 },
      { id: newId(), generationId: gen2, userId: user2.user.id, kind: "image", variantIndex: 1, status: "ready", width: 1024, height: 1024 },
      { id: newId(), generationId: gen2, userId: user2.user.id, kind: "image", variantIndex: 2, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user2.user.id, generationId: gen2, amount: 150 }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user2.user.id, generationId: gen2, variantIndex: 2, amount: 50, reason: "timeout" }));
    await db.delete(results).where(eq(results.generationId, gen2));

    const hist2 = await history(app, user2.headers);
    const refund2 = hist2.body.items.find((i: { title: string }) => i.title === "Возврат за неудачную генерацию");
    expect(refund2.note).toBe("Генерация не уложилась в срок");
    expect(refund2.note).not.toContain(EXPIRED_CREDITS_PARTIAL_REFUND);

    // 3. 2 варианта, 50 постоянных + 50 срочных, оба упали после сгорания (1-й вернул 50, 2-й вернул 0 без строки) → EXPIRED_CREDITS_PARTIAL_REFUND
    const user3 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: user3.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    await credits.grant(deps, { userId: user3.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId() });
    const gen3 = newId();
    await db.insert(generations).values({
      id: gen3, providerTaskId: newProviderTaskId(), userId: user3.user.id, clientId: newId(), prompt: "1 вернулся, 2 сгорел",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "failed", errorCode: "timeout",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: gen3, userId: user3.user.id, kind: "image", variantIndex: 0, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
      { id: newId(), generationId: gen3, userId: user3.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user3.user.id, generationId: gen3, amount: 100 }));
    clock.advance(20_000);
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user3.user.id, generationId: gen3, variantIndex: 0, amount: 50, reason: "timeout" }));
    const zeroSecond = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user3.user.id, generationId: gen3, variantIndex: 1, amount: 50, reason: "timeout" }));
    expect(zeroSecond?.refunded).toBe(0);

    const hist3 = await history(app, user3.headers);
    const charge3 = hist3.body.items.find((i: { title: string }) => i.title === "Генерация картинки");
    expect(charge3.note).toContain(EXPIRED_CREDITS_PARTIAL_REFUND);

    // 4. partial (1 готов + 1 упал с нулевым возвратом) → строка charge показывает EXPIRED_CREDITS_NO_REFUND
    const user4 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: user4.user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    const gen4 = newId();
    await db.insert(generations).values({
      id: gen4, providerTaskId: newProviderTaskId(), userId: user4.user.id, clientId: newId(), prompt: "partial zero refund",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "partial", errorCode: "provider_unavailable",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: gen4, userId: user4.user.id, kind: "image", variantIndex: 0, status: "ready", width: 1024, height: 1024 },
      { id: newId(), generationId: gen4, userId: user4.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "provider_unavailable", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user4.user.id, generationId: gen4, amount: 100 }));
    clock.advance(20_000);
    const zeroPartial = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user4.user.id, generationId: gen4, variantIndex: 1, amount: 50, reason: "provider_unavailable" }));
    expect(zeroPartial?.refunded).toBe(0);

    const hist4 = await history(app, user4.headers);
    const charge4 = hist4.body.items.find((i: { title: string }) => i.title === "Генерация картинки");
    expect(charge4.note).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`);
  });

  it("Audit10 F7 + F8: полный возврат 1-го из 2 вариантов не помечается partialExpired; partial после purge сохраняет EXPIRED_CREDITS_NO_REFUND", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;

    // 1. F7: count=2, 50 постоянных + 50 срочных (сгорели), оба упали (1-й вернул 50, 2-й 0)
    const userF7 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: userF7.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    await credits.grant(deps, { userId: userF7.user.id, amount: 50, actorId: admin.id, reason: null, clientId: newId() });
    const genF7 = newId();
    await db.insert(generations).values({
      id: genF7, providerTaskId: newProviderTaskId(), userId: userF7.user.id, clientId: newId(), prompt: "F7",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "failed", errorCode: "timeout",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: genF7, userId: userF7.user.id, kind: "image", variantIndex: 0, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
      { id: newId(), generationId: genF7, userId: userF7.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "timeout", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: userF7.user.id, generationId: genF7, amount: 100 }));
    clock.advance(20_000);
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userF7.user.id, generationId: genF7, variantIndex: 0, amount: 50, reason: "timeout" }));
    const zeroF7 = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userF7.user.id, generationId: genF7, variantIndex: 1, amount: 50, reason: "timeout" }));
    expect(zeroF7?.refunded).toBe(0);

    const histF7 = await history(app, userF7.headers);
    const refundF7 = histF7.body.items.find((i: { title: string }) => i.title === "Возврат за неудачную генерацию");
    const chargeF7 = histF7.body.items.find((i: { title: string }) => i.title === "Генерация картинки");
    expect(refundF7.amount).toBe(50);
    expect(refundF7.note).toBe("Генерация не уложилась в срок");
    expect(refundF7.note).not.toContain(EXPIRED_CREDITS_PARTIAL_REFUND);
    expect(chargeF7.note).toBe(`Генерация не уложилась в срок. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);

    const adminF7 = await credits.listOperations(db, userF7.user.id, { limit: 10 });
    expect(adminF7.items.find((i) => i.kind === "refund")?.reason).toBe("Генерация не уложилась в срок");
    expect(adminF7.items.find((i) => i.kind === "charge")?.reason).toBe(`Генерация не уложилась в срок. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);

    // 2. F8: partial (1 готов + 1 упал с нулевым возвратом) → физически удаляем все results (purge) → charge сохраняет EXPIRED_CREDITS_NO_REFUND
    const userF8 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: userF8.user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    const genF8 = newId();
    await db.insert(generations).values({
      id: genF8, providerTaskId: newProviderTaskId(), userId: userF8.user.id, clientId: newId(), prompt: "F8 partial purge",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "partial", errorCode: "provider_unavailable",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: genF8, userId: userF8.user.id, kind: "image", variantIndex: 0, status: "ready", width: 1024, height: 1024 },
      { id: newId(), generationId: genF8, userId: userF8.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "provider_unavailable", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: userF8.user.id, generationId: genF8, amount: 100 }));
    clock.advance(20_000);
    const zeroF8 = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userF8.user.id, generationId: genF8, variantIndex: 1, amount: 50, reason: "provider_unavailable" }));
    expect(zeroF8?.refunded).toBe(0);
    await db.delete(results).where(eq(results.generationId, genF8));

    const histF8 = await history(app, userF8.headers);
    const chargeF8 = histF8.body.items.find((i: { title: string }) => i.title === "Генерация картинки");
    expect(chargeF8.note).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`);
    const adminF8 = await credits.listOperations(db, userF8.user.id, { limit: 10 });
    expect(adminF8.items.find((i) => i.kind === "charge")?.reason).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`);
    expect(await expiredRefundLoss(db, { id: genF8, pricePerImage: 50, priceTotal: 100 }, "partial", "provider_unavailable", [], [])).toBe("full");
  });

  it("Audit11 F9: partial с ненулевым частичным возвратом (< pricePerImage) после purge сохраняет partial loss в expiredRefundLoss и истории", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const clock = createManualClock();
    const deps = { db, bus: createMemoryEventBus(), config: testConfig(), clock };
    const admin = (await loginAs(db, { role: "admin" })).user;

    // count=2, pricePerImage=50, priceTotal=100; 80 срочных + 20 постоянных → 1 готов, 1 упал после сгорания срочных → вернулось 20 (< 50)
    const userF9 = await loginAs(db, { balance: 0 });
    await credits.grant(deps, { userId: userF9.user.id, amount: 80, actorId: admin.id, reason: null, clientId: newId(), expiresAt: new Date(clock.ms() + 10_000) });
    await credits.grant(deps, { userId: userF9.user.id, amount: 20, actorId: admin.id, reason: null, clientId: newId() });
    const genF9 = newId();
    await db.insert(generations).values({
      id: genF9, providerTaskId: newProviderTaskId(), userId: userF9.user.id, clientId: newId(), prompt: "F9 partial purge",
      modelId: "gpt-image-2.5-flare", params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 }, count: 2,
      pricePerImage: 50, priceTotal: 100, priceVersion: "test", status: "partial", errorCode: "provider_unavailable",
      deadlineAt: new Date(clock.ms() + 60_000),
    });
    await db.insert(results).values([
      { id: newId(), generationId: genF9, userId: userF9.user.id, kind: "image", variantIndex: 0, status: "ready", width: 1024, height: 1024 },
      { id: newId(), generationId: genF9, userId: userF9.user.id, kind: "image", variantIndex: 1, status: "failed", failureCode: "provider_unavailable", width: 1024, height: 1024 },
    ]);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: userF9.user.id, generationId: genF9, amount: 100 }));
    clock.advance(20_000);
    const partialRes = await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: userF9.user.id, generationId: genF9, variantIndex: 1, amount: 50, reason: "provider_unavailable" }));
    expect(partialRes?.refunded).toBe(20);
    // Физически удаляем все results (purge)
    await db.delete(results).where(eq(results.generationId, genF9));

    expect(
      await expiredRefundLoss(
        db,
        { id: genF9, pricePerImage: 50, priceTotal: 100 },
        "partial",
        "provider_unavailable",
        [],
        [{ amount: 20, reason: "provider_unavailable" }],
      ),
    ).toBe("partial");

    const histF9 = await history(app, userF9.headers);
    const refundF9 = histF9.body.items.find((i: { title: string }) => i.title === "Возврат за неудачную генерацию");
    expect(refundF9).toMatchObject({
      amount: 20,
      note: `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    });
    const adminF9 = await credits.listOperations(db, userF9.user.id, { limit: 10 });
    expect(adminF9.items.find((i) => i.kind === "refund")?.reason).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);
  });
});
