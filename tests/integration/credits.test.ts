import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as credits from "@server/credits";
import { InsufficientCreditsError } from "@server/credits";
import { withTransaction, type Db } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import { creditOperations, generations, users } from "@server/db/schema";
import { systemClock } from "@server/deps";
import { createMemoryEventBus } from "@server/events/bus";
import type { AppEvent } from "@server/events/types";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

function setup() {
  const db = testDb.current.db;
  const bus = createMemoryEventBus();
  return { db, bus, deps: { db, bus, config: testConfig(), clock: systemClock } };
}

async function createUser(db: Db, balance = 0) {
  const { user } = await loginAs(db, { balance });
  return user;
}

async function createGeneration(db: Db, userId: string, price = 10) {
  const id = newId();
  await db.insert(generations).values({
    id,
    providerTaskId: newProviderTaskId(),
    userId,
    clientId: newId(),
    prompt: "кот на подоконнике",
    modelId: "gpt-image-2.5-flare",
    params: { resolution: "1k", aspect: "1:1", width: 1024, height: 1024 },
    count: 1,
    pricePerImage: price,
    priceTotal: price,
    priceVersion: "test",
    deadlineAt: new Date(Date.now() + 60_000),
  });
  return id;
}

async function balance(db: Db, userId: string) {
  const [row] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
  return row!.balance;
}

async function operations(db: Db, userId: string) {
  return db.select().from(creditOperations).where(eq(creditOperations.userId, userId)).orderBy(asc(creditOperations.id));
}

function recordEvents(bus: ReturnType<typeof createMemoryEventBus>, userId: string) {
  const events: AppEvent[] = [];
  bus.subscribe(userId, (event) => events.push(event));
  return events;
}

describe("charge", () => {
  it("списывает, пишет операцию с отрицательной суммой и balance_after", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 50);
    const generationId = await createGeneration(db, user.id);

    const result = await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 20 }));

    expect(result).toEqual({ balance: 30 });
    expect(await balance(db, user.id)).toBe(30);
    const [operation] = await operations(db, user.id);
    expect(operation).toMatchObject({ kind: "charge", amount: -20, balanceAfter: 30, generationId });
  });

  it("при нехватке — insufficient_credits и никаких изменений", async () => {
    const { db, bus, deps } = setup();
    const user = await createUser(db, 5);
    const generationId = await createGeneration(db, user.id);
    const events = recordEvents(bus, user.id);

    const attempt = withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 }));

    await expect(attempt).rejects.toBeInstanceOf(InsufficientCreditsError);
    await expect(attempt).rejects.toMatchObject({ message: "insufficient_credits", balance: 5, price: 10 });
    expect(await balance(db, user.id)).toBe(5);
    expect(await operations(db, user.id)).toEqual([]);
    expect(events).toEqual([]);
  });

  it("два одновременных списания при балансе на одно — принято одно, баланс не уходит в минус (SC-004)", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 10);
    const first = await createGeneration(db, user.id);
    const second = await createGeneration(db, user.id);

    const outcomes = await Promise.allSettled(
      [first, second].map((generationId) =>
        withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 })),
      ),
    );

    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientCreditsError);
    expect(await balance(db, user.id)).toBe(0);
    expect(await operations(db, user.id)).toHaveLength(1);
  });

  it("много одновременных списаний принимаются ровно на сумму баланса", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 30);
    const generationIds = await Promise.all(Array.from({ length: 8 }, () => createGeneration(db, user.id)));

    const outcomes = await Promise.allSettled(
      generationIds.map((generationId) =>
        withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 })),
      ),
    );

    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(3);
    expect(await balance(db, user.id)).toBe(0);
    const charges = await operations(db, user.id);
    expect(charges).toHaveLength(3);
    expect(charges.map((o) => o.balanceAfter).sort()).toEqual([0, 10, 20]);
  });

  it("второе списание той же генерации отклоняется индексом, баланс не меняется", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 100);
    const generationId = await createGeneration(db, user.id);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 }));

    await expect(
      withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 })),
    ).rejects.toThrow();

    expect(await balance(db, user.id)).toBe(90);
    expect(await operations(db, user.id)).toHaveLength(1);
  });

  it("откат транзакции вызывающего отменяет списание и не публикует событие", async () => {
    const { db, bus, deps } = setup();
    const user = await createUser(db, 100);
    const generationId = await createGeneration(db, user.id);
    const events = recordEvents(bus, user.id);

    await expect(
      withTransaction(db, async (tx) => {
        await credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 });
        throw new Error("провайдер не принял задачу");
      }),
    ).rejects.toThrow("провайдер не принял задачу");

    expect(await balance(db, user.id)).toBe(100);
    expect(await operations(db, user.id)).toEqual([]);
    expect(events).toEqual([]);
  });

  it("сумма должна быть положительным целым", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 100);
    const generationId = await createGeneration(db, user.id);
    for (const amount of [0, -5, 1.5]) {
      await expect(
        withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount })),
      ).rejects.toThrow();
    }
    expect(await balance(db, user.id)).toBe(100);
  });
});

describe("refund", () => {
  it("возвращает за вариант, пишет код причины и variant_index", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 40);
    const generationId = await createGeneration(db, user.id);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 40 }));

    const result = await withTransaction(db, (tx) =>
      credits.refund(deps, tx, { userId: user.id, generationId, variantIndex: 2, amount: 10, reason: "provider_error" }),
    );

    expect(result).toEqual({ balance: 10, refunded: 10 });
    const refund = (await operations(db, user.id)).find((o) => o.kind === "refund");
    expect(refund).toMatchObject({ amount: 10, balanceAfter: 10, generationId, variantIndex: 2, reason: "provider_error" });
  });

  it("второй возврат того же варианта — null без ошибки, транзакция вызывающего продолжается", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 0);
    const generationId = await createGeneration(db, user.id);
    const input = { userId: user.id, generationId, variantIndex: 0, amount: 10, reason: "timeout" };
    await withTransaction(db, (tx) => credits.refund(deps, tx, input));

    const repeated = await withTransaction(db, async (tx) => {
      const result = await credits.refund(deps, tx, input);
      // После повтора транзакция жива: вызывающий дальше обновляет свои записи.
      await tx.update(generations).set({ status: "failed" }).where(eq(generations.id, generationId));
      return result;
    });

    expect(repeated).toBeNull();
    expect(await balance(db, user.id)).toBe(10);
    expect((await operations(db, user.id)).filter((o) => o.kind === "refund")).toHaveLength(1);
    const [generation] = await db.select().from(generations).where(eq(generations.id, generationId));
    expect(generation!.status).toBe("failed");
  });

  it("одновременные возвраты того же варианта (опрос и вебхук) — возврат один", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 0);
    const generationId = await createGeneration(db, user.id);
    const input = { userId: user.id, generationId, variantIndex: 1, amount: 15, reason: "provider_error" };

    const results = await Promise.all(
      Array.from({ length: 4 }, () => withTransaction(db, (tx) => credits.refund(deps, tx, input))),
    );

    expect(results.filter((r) => r !== null)).toEqual([{ balance: 15, refunded: 15 }]);
    expect(await balance(db, user.id)).toBe(15);
  });

  it("разные варианты одной генерации возвращаются каждый", async () => {
    const { db, deps } = setup();
    const user = await createUser(db, 0);
    const generationId = await createGeneration(db, user.id);
    for (const variantIndex of [0, 1, 2]) {
      await withTransaction(db, (tx) =>
        credits.refund(deps, tx, { userId: user.id, generationId, variantIndex, amount: 5, reason: "provider_error" }),
      );
    }
    expect(await balance(db, user.id)).toBe(15);
  });
});

describe("grant", () => {
  it("начисляет, записывает админа и причину", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const clientId = newId();

    const result = await credits.grant(deps, { userId: user.id, amount: 1000, actorId: admin.id, reason: "старт", clientId });

    expect(result.balance).toBe(1000);
    expect(result.operation).toMatchObject({
      kind: "grant",
      amount: 1000,
      balanceAfter: 1000,
      actorId: admin.id,
      reason: "старт",
      clientId,
      userId: user.id,
    });
    expect(await balance(db, user.id)).toBe(1000);
  });

  it("повтор с тем же clientId не начисляет дважды и возвращает прежнюю операцию", async () => {
    const { db, bus, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const input = { userId: user.id, amount: 500, actorId: admin.id, reason: null, clientId: newId() };
    const events = recordEvents(bus, user.id);

    const first = await credits.grant(deps, input);
    const second = await credits.grant(deps, input);

    expect(second.operation.id).toBe(first.operation.id);
    expect(second.balance).toBe(500);
    expect(await balance(db, user.id)).toBe(500);
    expect(await operations(db, user.id)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it("одновременные повторы с тем же clientId — одно начисление", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const input = { userId: user.id, amount: 300, actorId: admin.id, reason: null, clientId: newId() };

    const results = await Promise.all(Array.from({ length: 4 }, () => credits.grant(deps, input)));

    expect(new Set(results.map((r) => r.operation.id)).size).toBe(1);
    expect(await balance(db, user.id)).toBe(300);
    expect(await operations(db, user.id)).toHaveLength(1);
  });

  it("повтор с тем же clientId, но другим reason или expiresAt — 409 conflict", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const expiresA = new Date(Date.now() + 3 * 86_400_000);
    const expiresB = new Date(Date.now() + 5 * 86_400_000);

    const clientId1 = newId();
    const first = await credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "бонус", expiresAt: expiresA, clientId: clientId1 });
    // Точный повтор проходит как repeated.
    const same = await credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "бонус", expiresAt: expiresA, clientId: clientId1 });
    expect(same.repeated).toBe(true);
    expect(same.operation.id).toBe(first.operation.id);

    // Другой reason → 409.
    await expect(
      credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "другое", expiresAt: expiresA, clientId: clientId1 }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    await expect(
      credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: null, expiresAt: expiresA, clientId: clientId1 }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    // Другой expiresAt или снятие срока → 409.
    await expect(
      credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "бонус", expiresAt: expiresB, clientId: clientId1 }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    await expect(
      credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "бонус", expiresAt: null, clientId: clientId1 }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    // Бессрочное начисление vs повтор со сроком → 409.
    const clientId2 = newId();
    await credits.grant(deps, { userId: user.id, amount: 50, actorId: admin.id, reason: null, clientId: clientId2 });
    await expect(
      credits.grant(deps, { userId: user.id, amount: 50, actorId: admin.id, reason: null, expiresAt: expiresA, clientId: clientId2 }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("Audit13 Task8: debit повтор с тем же clientId сверяет reason — другой reason даёт 409 conflict", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 500);
    const clientId = newId();

    const first = await credits.debit(deps, {
      userId: user.id,
      amount: 100,
      actorId: admin.id,
      reason: "корректировка",
      clientId,
    });
    expect(first.balance).toBe(400);

    // Точный повтор с тем же reason проходит как repeated
    const same = await credits.debit(deps, {
      userId: user.id,
      amount: 100,
      actorId: admin.id,
      reason: "корректировка",
      clientId,
    });
    expect(same.repeated).toBe(true);
    expect(same.operation.id).toBe(first.operation.id);
    expect(await balance(db, user.id)).toBe(400);

    // Повтор с другим reason или null → 409 conflict
    await expect(
      credits.debit(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: "другая причина", clientId }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    await expect(
      credits.debit(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: null, clientId }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(await balance(db, user.id)).toBe(400);
  });

  it("неизвестный пользователь — ошибка, ничего не записано", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    await expect(
      credits.grant(deps, { userId: newId(), amount: 10, actorId: admin.id, reason: null, clientId: newId() }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("сумма должна быть положительным целым", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    for (const amount of [0, -100, 2.5]) {
      await expect(
        credits.grant(deps, { userId: user.id, amount, actorId: admin.id, reason: null, clientId: newId() }),
      ).rejects.toThrow();
    }
    expect(await balance(db, user.id)).toBe(0);
  });
});

describe("история и баланс", () => {
  it("balance_after верен в цепочке начисление → списание → возврат", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const generationId = await createGeneration(db, user.id);

    await credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId() });
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 30 }));
    await withTransaction(db, (tx) =>
      credits.refund(deps, tx, { userId: user.id, generationId, variantIndex: 0, amount: 10, reason: "timeout" }),
    );

    const history = await operations(db, user.id);
    expect(history.map((o) => [o.kind, o.amount, o.balanceAfter])).toEqual([
      ["grant", 100, 100],
      ["charge", -30, 70],
      ["refund", 10, 80],
    ]);
    expect(await credits.balanceOf(db, user.id)).toBe(80);
  });

  it("каждое изменение публикует balance с причиной после коммита", async () => {
    const { db, bus, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    const generationId = await createGeneration(db, user.id);
    const events = recordEvents(bus, user.id);

    await credits.grant(deps, { userId: user.id, amount: 100, actorId: admin.id, reason: null, clientId: newId() });
    await withTransaction(db, async (tx) => {
      await credits.charge(deps, tx, { userId: user.id, generationId, amount: 30 });
      expect(events).toHaveLength(1); // до коммита события о списании ещё нет
    });
    await withTransaction(db, (tx) =>
      credits.refund(deps, tx, { userId: user.id, generationId, variantIndex: 0, amount: 10, reason: "timeout" }),
    );

    expect(events).toEqual([
      { type: "balance", data: { balance: 100, reason: "grant", expiring: { amount: 0, expiresAt: null } } },
      { type: "balance", data: { balance: 70, reason: "charge", expiring: { amount: 0, expiresAt: null } } },
      { type: "balance", data: { balance: 80, reason: "refund", expiring: { amount: 0, expiresAt: null } } },
    ]);
  });

  it("listOperations отдаёт от новых к старым страницами по курсору", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    for (const amount of [1, 2, 3, 4, 5]) {
      await credits.grant(deps, { userId: user.id, amount, actorId: admin.id, reason: null, clientId: newId() });
    }

    const first = await credits.listOperations(db, user.id, { limit: 2 });
    const second = await credits.listOperations(db, user.id, { limit: 2, cursor: first.nextCursor! });
    const third = await credits.listOperations(db, user.id, { limit: 2, cursor: second.nextCursor! });

    expect([...first.items, ...second.items, ...third.items].map((o) => o.amount)).toEqual([5, 4, 3, 2, 1]);
    expect(first.nextCursor).not.toBeNull();
    expect(third.nextCursor).toBeNull();
  });

  it("listOperations: причина возврата — русской фразой, а не кодом; причина начисления — как написал админ", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 10);
    const generationId = await createGeneration(db, user.id);
    await withTransaction(db, (tx) => credits.charge(deps, tx, { userId: user.id, generationId, amount: 10 }));
    await withTransaction(db, (tx) => credits.refund(deps, tx, { userId: user.id, generationId, variantIndex: 0, amount: 10, reason: "timeout" }));
    await credits.grant(deps, { userId: user.id, amount: 5, actorId: admin.id, reason: "timeout", clientId: newId() });

    const { items } = await credits.listOperations(db, user.id, { limit: 10 });

    expect(items.find((o) => o.kind === "refund")?.reason).toBe("Генерация не уложилась в срок");
    expect(items.find((o) => o.kind === "grant")?.reason).toBe("timeout");
  });

  it("на ровной границе страницы следующего курсора нет", async () => {
    const { db, deps } = setup();
    const admin = (await loginAs(db, { role: "admin" })).user;
    const user = await createUser(db, 0);
    for (const amount of [1, 2]) {
      await credits.grant(deps, { userId: user.id, amount, actorId: admin.id, reason: null, clientId: newId() });
    }
    const page = await credits.listOperations(db, user.id, { limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeNull();
  });

  it("bootstrap отдаёт настоящий баланс", async () => {
    const { db } = setup();
    const { app } = createTestApp(db);
    const session = await loginAs(db, { balance: 1234 });
    const response = await app.request("/api/bootstrap", { headers: session.headers });
    expect((await response.json()).balance).toBe(1234);
  });
});
