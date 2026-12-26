import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "@server/db/ids";
import { creditLots, users } from "@server/db/schema";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function asAdmin() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const session = await loginAs(db, { role: "admin" });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...session.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { app, deps, db, session, send };
}

describe("доступ к /api/admin/*", () => {
  it("обычный пользователь получает 403 forbidden на каждом адресе (US5-2)", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const session = await loginAs(db, { role: "user" });
    const target = newId();
    const requests: [string, string, unknown?][] = [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", { email: "x@test.local" }],
      ["PATCH", `/api/admin/users/${target}`, { access: "blocked" }],
      ["POST", `/api/admin/users/${target}/grants`, { amount: 10, reason: null, clientId: newId() }],
      ["GET", `/api/admin/users/${target}/operations`],
    ];
    for (const [method, path, body] of requests) {
      const response = await app.request(path, {
        method,
        headers: { ...session.headers, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json()).toMatchObject({ error: "forbidden" });
    }
    const [row] = await db.select().from(users).where(eq(users.email, "x@test.local"));
    expect(row).toBeUndefined();
  });

  it("без сессии — 401", async () => {
    const { app } = createTestApp(testDb.current.db);
    const response = await app.request("/api/admin/users");
    expect(response.status).toBe(401);
  });
});

describe("POST /api/admin/users", () => {
  it("создаёт клиента с почтой в нижнем регистре, повтор — 409", async () => {
    const { send } = await asAdmin();
    const email = `New.Person-${newId()}@Example.COM`;

    const created = await send("POST", "/api/admin/users", { email: `  ${email} `, password: "длинный-пароль" });
    expect(created.status).toBe(201);
    const user = (await created.json()).user;
    expect(user).toMatchObject({ email: email.toLowerCase(), access: "active", role: "user", balance: 0, hasPassword: true });

    const repeated = await send("POST", "/api/admin/users", { email: email.toUpperCase(), password: "длинный-пароль" });
    expect(repeated.status).toBe(409);
  });

  it("неверная почта — 422 invalid", async () => {
    const { send } = await asAdmin();
    const response = await send("POST", "/api/admin/users", { email: "не почта", password: "длинный-пароль" });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: "invalid" });
  });
});

describe("PATCH /api/admin/users/:id", () => {
  it("меняет access: блокировка и разблокировка", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;

    const blocked = await send("PATCH", `/api/admin/users/${target.id}`, { access: "blocked" });
    expect(blocked.status).toBe(200);
    expect((await blocked.json()).user).toMatchObject({ id: target.id, access: "blocked" });

    const active = await send("PATCH", `/api/admin/users/${target.id}`, { access: "active" });
    expect((await active.json()).user.access).toBe("active");
  });

  it("недопустимое значение — 422, неизвестный id — 404", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { access: "invited" })).status).toBe(422);
    expect((await send("PATCH", `/api/admin/users/${newId()}`, { access: "blocked" })).status).toBe(404);
    expect((await send("PATCH", `/api/admin/users/not-a-uuid`, { access: "blocked" })).status).toBe(404);
  });

  it("себя заблокировать нельзя: 409, доступ не меняется", async () => {
    const { db, send, session } = await asAdmin();
    const response = await send("PATCH", `/api/admin/users/${session.user.id}`, { access: "blocked" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "conflict", message: "Себе закрыть доступ нельзя" });
    expect((await db.select().from(users).where(eq(users.id, session.user.id)))[0]!.access).not.toBe("blocked");
  });

  it("валюта и курс проверяются по итоговому состоянию в БД", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const path = `/api/admin/users/${target.id}`;

    // 1. Валидный creditScale без валюты допустим (200), отображение остаётся в кредитах.
    expect((await send("PATCH", path, { creditScale: 500 })).status).toBe(200);

    // Задаём валидную пару.
    expect((await send("PATCH", path, { creditCurrency: "RUB", creditScale: 500 })).status).toBe(200);

    // 2. Сброс одного creditScale в null при живой валюте → 422, в БД курс не сбрасывается.
    const dropScale = await send("PATCH", path, { creditScale: null });
    expect(dropScale.status).toBe(422);
    expect(await dropScale.json()).toMatchObject({ error: "invalid", message: "Укажите курс кредитов" });
    expect((await db.select().from(users).where(eq(users.id, target.id)))[0]).toMatchObject({ creditCurrency: "RUB", creditScale: 500 });

    // 3. Смена только creditCurrency при валидном creditScale в БД → 200, курс сохраняется.
    const changeCurrencyOnly = await send("PATCH", path, { creditCurrency: "EUR" });
    expect(changeCurrencyOnly.status).toBe(200);
    expect((await changeCurrencyOnly.json()).user).toMatchObject({ creditCurrency: "EUR", creditScale: 500 });

    // 4. Сброс валюты в null очищает и курс в БД.
    const clearCurrency = await send("PATCH", path, { creditCurrency: null });
    expect(clearCurrency.status).toBe(200);
    expect((await clearCurrency.json()).user).toMatchObject({ creditCurrency: null, creditScale: null });
    expect((await db.select().from(users).where(eq(users.id, target.id)))[0]).toMatchObject({ creditCurrency: null, creditScale: null });

    // 5. Установка валюты без курса в БД → 422.
    expect((await send("PATCH", path, { creditCurrency: "USD" })).status).toBe(422);
  });
});

describe("POST /api/admin/users/:id/grants", () => {
  it("начисление в валюте проверяет актуальную цену и валюту под блокировкой кошелька", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const path = `/api/admin/users/${target.id}`;
    expect((await send("PATCH", path, { creditCurrency: "EUR" })).status).toBe(422);
    expect((await send("PATCH", path, { creditCurrency: "EUR", creditScale: 0.001 })).status).toBe(200);
    const body = { amount: 3000, clientId: newId() };
    for (const expectedRate of [{ currency: "USD", rate: 0.001 }, { currency: "EUR", rate: 0.01 }]) {
      expect((await send("POST", path + "/grants", { ...body, expectedRate })).status).toBe(409);
    }
    const result = await send("POST", path + "/grants", { ...body, expectedRate: { currency: "EUR", rate: 0.001 } });
    expect(await result.json()).toMatchObject({ balance: 3000 });
  });

  it("возвращает операцию и баланс; повтор с тем же clientId не начисляет дважды", async () => {
    const { db, session, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const body = { amount: 6_000_000, reason: "на пробу", clientId: newId() };

    const first = await send("POST", `/api/admin/users/${target.id}/grants`, body);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({
      balance: 6_000_000,
      operation: { kind: "grant", amount: 6_000_000, balanceAfter: 6_000_000, reason: "на пробу", actorId: session.user.id },
    });

    const repeated = await send("POST", `/api/admin/users/${target.id}/grants`, body);
    const repeatedBody = await repeated.json();
    expect(repeatedBody.operation.id).toBe(firstBody.operation.id);
    expect(repeatedBody.balance).toBe(6_000_000);
    // Повтор назван повтором: админ, который хотел начислить ещё столько же, видит, что второго начисления не было.
    expect(firstBody.repeated).toBeUndefined();
    expect(repeatedBody.repeated).toBe(true);
  });

  it("тот же clientId у другого человека или с другой суммой — 409, чужая операция не отдаётся (аудит 33, P)", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const other = (await loginAs(db)).user;
    const body = { amount: 1000, reason: "на пробу", clientId: newId() };
    expect((await send("POST", `/api/admin/users/${target.id}/grants`, body)).status).toBe(200);

    const otherUser = await send("POST", `/api/admin/users/${other.id}/grants`, body);
    expect(otherUser.status).toBe(409);
    expect(JSON.stringify(await otherUser.json())).not.toContain(target.id);
    expect((await send("POST", `/api/admin/users/${target.id}/grants`, { ...body, amount: 999 })).status).toBe(409);
  });

  it("сумма не положительная или дробная — 422; неизвестный пользователь — 404", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    for (const amount of [0, -5, 1.5, "100", 10_000_001]) {
      const response = await send("POST", `/api/admin/users/${target.id}/grants`, { amount, clientId: newId() });
      expect(response.status, String(amount)).toBe(422);
    }
    const missing = await send("POST", `/api/admin/users/${newId()}/grants`, { amount: 5, clientId: newId() });
    expect(missing.status).toBe(404);
  });

  it("со сроком: создаёт партию, баланс и срок видны в списке; срок в прошлом — 422", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db, { email: `lot-${newId()}@test.local`, balance: 5 })).user;
    const expiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString();

    const granted = await send("POST", `/api/admin/users/${target.id}/grants`, { amount: 100, clientId: newId(), expiresAt });
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({ balance: 105, operation: { kind: "grant", amount: 100, expiringAmount: 100 } });
    expect(await db.select().from(creditLots).where(eq(creditLots.userId, target.id))).toEqual([
      expect.objectContaining({ credits: 100, remaining: 100, expiresAt: new Date(expiresAt) }),
    ]);

    const list = await (await send("GET", `/api/admin/users?query=${encodeURIComponent(target.email)}`)).json();
    expect(list.users).toEqual([expect.objectContaining({ id: target.id, balance: 105, expiring: { amount: 100, expiresAt } })]);

    const past = await send("POST", `/api/admin/users/${target.id}/grants`, { amount: 10, clientId: newId(), expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(past.status).toBe(422);
  });

  it("начисление видно в списке пользователей", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db, { email: `rich-${newId()}@test.local` })).user;
    await send("POST", `/api/admin/users/${target.id}/grants`, { amount: 777, clientId: newId() });
    const list = await (await send("GET", `/api/admin/users?query=${encodeURIComponent(target.email)}`)).json();
    expect(list.users).toEqual([expect.objectContaining({ id: target.id, balance: 777 })]);
  });
});

describe("GET /api/admin/users/:id/operations", () => {
  it("отдаёт историю от новых к старым с курсором", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    for (const amount of [10, 20, 30]) {
      await send("POST", `/api/admin/users/${target.id}/grants`, { amount, reason: null, clientId: newId() });
    }

    const first = await (await send("GET", `/api/admin/users/${target.id}/operations?limit=2`)).json();
    expect(first.items.map((o: { amount: number }) => o.amount)).toEqual([30, 20]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await (
      await send("GET", `/api/admin/users/${target.id}/operations?limit=2&cursor=${first.nextCursor}`)
    ).json();
    expect(second.items.map((o: { amount: number }) => o.amount)).toEqual([10]);
    expect(second.nextCursor).toBeNull();
  });

  it("неизвестный пользователь — 404, плохой курсор — 422", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    expect((await send("GET", `/api/admin/users/${newId()}/operations`)).status).toBe(404);
    expect((await send("GET", `/api/admin/users/${target.id}/operations?cursor=abc`)).status).toBe(422);
  });
});

describe("GET /api/admin/users", () => {
  it("отдаёт почту, доступ, роль, баланс и дату входа", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db, { email: `list-${newId()}@test.local`, balance: 42, access: "blocked" })).user;
    const lastSeenAt = new Date("2026-10-01T10:00:00Z");
    await db.update(users).set({ lastSeenAt }).where(eq(users.id, target.id));

    const response = await send("GET", "/api/admin/users");
    expect(response.status).toBe(200);
    const { users: list } = await response.json();
    expect(list).toContainEqual({
      id: target.id,
      email: target.email,
      name: null,
      access: "blocked",
      role: "user",
      balance: 42,
      expiring: { amount: 0, expiresAt: null },
      lastSeenAt: lastSeenAt.toISOString(),
      createdAt: expect.any(String),
      accessUntil: null,
      hasPassword: false,
      keySetId: expect.any(String),
      priceMarkup: null,
      creditScale: null,
      creditCurrency: null,
      mcpEnabled: false,
    });
  });

  it("поиск ?query= по части почты без учёта регистра", async () => {
    const { db, send } = await asAdmin();
    const marker = `needle${Date.now().toString(36)}`;
    const match = (await loginAs(db, { email: `${marker}@test.local` })).user;
    await loginAs(db, { email: `other-${newId()}@test.local` });

    const { users: found } = await (await send("GET", `/api/admin/users?query=${marker.toUpperCase()}`)).json();
    expect(found.map((u: { id: string }) => u.id)).toEqual([match.id]);
  });

  it("символы % и _ в запросе ищутся буквально", async () => {
    const { db, send } = await asAdmin();
    await loginAs(db, { email: `plain-${newId()}@test.local` });
    const { users: found } = await (await send("GET", `/api/admin/users?query=${encodeURIComponent("%")}`)).json();
    expect(found).toEqual([]);
  });
});
