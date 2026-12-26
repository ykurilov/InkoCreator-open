import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "@server/db/ids";
import { createSession, SESSION_COOKIE } from "@server/access/sessions";
import { creditLots, creditOperations, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { createTestApp } from "../helpers/app";
import { createTestKeySet } from "../helpers/key-sets";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Этап 4: клиент создаётся одним запросом (набор, валюта, срок, стартовые кредиты), админ списывает кредиты,
// а открытые вкладки клиента узнают, что каталог и цены изменились.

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

const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

describe("POST /api/admin/users — всё сразу", () => {
  it("набор, валюта, срок доступа и стартовые кредиты со сроком — в одном запросе", async () => {
    const { db, send, session } = await asAdmin();
    const keySetId = await createTestKeySet(db, { name: "Для нового клиента" });
    const accessUntil = future(30);
    const expiresAt = future(10);
    const email = `fresh-${newId()}@test.local`;

    const response = await send("POST", "/api/admin/users", {
      email,
      password: "длинный-пароль",
      name: "Анна",
      keySetId,
      creditCurrency: "RUB", creditScale: 0.002,
      accessUntil,
      grant: { amount: 100000, reason: null, expiresAt, clientId: newId() },
    });

    expect(response.status).toBe(201);
    const { user } = await response.json();
    expect(user).toMatchObject({
      email,
      name: "Анна",
      keySetId,
      creditCurrency: "RUB", creditScale: 0.002,
      accessUntil,
      balance: 100000,
      expiring: { amount: 100000, expiresAt },
    });
    const [operation] = await db.select().from(creditOperations).where(eq(creditOperations.userId, user.id));
    expect(operation).toMatchObject({ kind: "grant", amount: 100000, reason: null, actorId: session.user.id });
    expect(operation!.creditLotId).not.toBeNull();
  });

  it("почта занята — 409, и ни кредитов, ни следов от неудачного создания", async () => {
    const { db, send } = await asAdmin();
    const taken = await loginAs(db);
    const response = await send("POST", "/api/admin/users", {
      email: taken.user.email,
      password: "длинный-пароль",
      grant: { amount: 100, clientId: newId() },
    });
    expect(response.status).toBe(409);
    expect(await db.select().from(creditOperations).where(eq(creditOperations.userId, taken.user.id))).toEqual([]);
  });

  it("набор ключей не найден — 404, клиент не создаётся", async () => {
    const { db, send } = await asAdmin();
    const email = `ghost-${newId()}@test.local`;
    const response = await send("POST", "/api/admin/users", { email, password: "длинный-пароль", keySetId: newId() });
    expect(response.status).toBe(404);
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });

  it("срок стартовых кредитов в прошлом — отказ, клиент не создаётся", async () => {
    const { db, send } = await asAdmin();
    const email = `late-${newId()}@test.local`;
    const response = await send("POST", "/api/admin/users", {
      email,
      password: "длинный-пароль",
      grant: { amount: 100, expiresAt: new Date(Date.now() - 86_400_000).toISOString(), clientId: newId() },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });

  it("без необязательного — как раньше: ни набора, ни наценки, ни срока, ни кредитов", async () => {
    const { send } = await asAdmin();
    const response = await send("POST", "/api/admin/users", { email: `plain-${newId()}@test.local`, password: "длинный-пароль" });
    expect(response.status).toBe(201);
    expect((await response.json()).user).toMatchObject({ keySetId: null, priceMarkup: null, accessUntil: null, balance: 0 });
  });
});

describe("GET /api/admin/users/:id", () => {
  it("возвращает карточку клиента с актуальным балансом (без сгоревших партий)", async () => {
    const { db, send } = await asAdmin();
    const keySetId = await createTestKeySet(db, { name: "Для карточки" });
    const target = (await loginAs(db, { name: "Иван", balance: 500, keySetId })).user;
    await db.insert(creditLots).values({ id: newId(), userId: target.id, credits: 200, remaining: 200, expiresAt: new Date(Date.now() - 3_600_000) });

    const response = await send("GET", `/api/admin/users/${target.id}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user).toMatchObject({
      id: target.id,
      email: target.email,
      name: "Иван",
      keySetId,
      balance: 300,
    });
  });

  it("неизвестный UUID или невалидный UUID — 404; не админу — 403", async () => {
    const { app, db, send } = await asAdmin();
    const plain = await loginAs(db);

    expect((await send("GET", `/api/admin/users/${newId()}`)).status).toBe(404);
    expect((await send("GET", "/api/admin/users/not-a-uuid")).status).toBe(404);
    expect((await app.request(`/api/admin/users/${plain.user.id}`, { headers: plain.headers })).status).toBe(403);
  });
});

describe("PATCH /api/admin/users/:id — имя", () => {
  it("меняет и стирает имя", async () => {
    const { send } = await asAdmin();
    const created = await (await send("POST", "/api/admin/users", { email: `named-${newId()}@test.local`, password: "длинный-пароль" })).json();

    const renamed = await send("PATCH", `/api/admin/users/${created.user.id}`, { name: "  Борис  " });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).user.name).toBe("Борис");

    const cleared = await send("PATCH", `/api/admin/users/${created.user.id}`, { name: "" });
    expect((await cleared.json()).user.name).toBeNull();
  });
});

describe("POST /api/admin/users/:id/password", () => {
  it("админ меняет пароль себе: его сессия остаётся, остальные закрываются", async () => {
    const { app, db, send, session } = await asAdmin();
    const otherSession = await createSession(db, session.user.id, new Date());

    const response = await send("POST", `/api/admin/users/${session.user.id}/password`, { password: "новый-длинный-пароль" });

    expect(response.status).toBe(200);
    expect((await app.request("/api/auth/me", { headers: session.headers })).status).toBe(200);
    expect((await app.request("/api/auth/me", { headers: { cookie: `${SESSION_COOKIE}=${otherSession}` } })).status).toBe(401);
  });

  it("клиенту: все его сессии закрываются", async () => {
    const { app, db, send } = await asAdmin();
    const target = await loginAs(db);

    expect((await send("POST", `/api/admin/users/${target.user.id}/password`, { password: "новый-длинный-пароль" })).status).toBe(200);

    expect((await app.request("/api/auth/me", { headers: target.headers })).status).toBe(401);
  });
});

describe("GET /api/admin/users — сортировка по балансу", () => {
  it("balance_desc идёт по тому балансу, что показан в списке: без сгоревших, но ещё не списанных партий", async () => {
    const { db, send } = await asAdmin();
    const marker = `sortbal-${newId().slice(0, 8)}`;
    const burned = (await loginAs(db, { email: `${marker}-burned@test.local`, balance: 500 })).user;
    const plain = (await loginAs(db, { email: `${marker}-plain@test.local`, balance: 300 })).user;
    await db.insert(creditLots).values({ id: newId(), userId: burned.id, credits: 400, remaining: 400, expiresAt: new Date(Date.now() - 3_600_000) });

    const response = await send("GET", `/api/admin/users?query=${marker}&sort=balance_desc`);

    const { users: listed } = await response.json();
    expect(listed.map((user: { id: string; balance: number }) => [user.id, user.balance])).toEqual([
      [plain.id, 300],
      [burned.id, 100],
    ]);
  });
});

describe("POST /api/admin/users/:id/debits", () => {
  it("списывает: сначала кредиты со сроком, запись в истории с комментарием", async () => {
    const { db, send, session } = await asAdmin();
    const target = (await loginAs(db)).user;
    await send("POST", `/api/admin/users/${target.id}/grants`, { amount: 300, clientId: newId() });
    await send("POST", `/api/admin/users/${target.id}/grants`, { amount: 200, clientId: newId(), expiresAt: future(5) });

    const response = await send("POST", `/api/admin/users/${target.id}/debits`, { amount: 250, reason: "ошибочное начисление", clientId: newId() });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      balance: 250,
      operation: { kind: "debit", amount: -250, balanceAfter: 250, reason: "ошибочное начисление", actorId: session.user.id, expiringAmount: -200 },
    });
    const [row] = await db.select().from(users).where(eq(users.id, target.id));
    expect(row).toMatchObject({ balance: 250, expiringBalance: 0 });
    const history = await (await send("GET", `/api/admin/users/${target.id}/operations`)).json();
    expect(history.items[0]).toMatchObject({ kind: "debit", amount: -250 });
  });

  it("повтор с тем же clientId не списывает второй раз", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db, { balance: 1000 })).user;
    const body = { amount: 400, clientId: newId() };
    const first = await (await send("POST", `/api/admin/users/${target.id}/debits`, body)).json();
    const again = await (await send("POST", `/api/admin/users/${target.id}/debits`, body)).json();
    expect(first.balance).toBe(600);
    expect(again).toMatchObject({ balance: 600, repeated: true });
    expect(again.operation.id).toBe(first.operation.id);
  });

  it("больше, чем на балансе, — 409, баланс не меняется", async () => {
    const { db, send } = await asAdmin();
    const target = (await loginAs(db, { balance: 100 })).user;
    const response = await send("POST", `/api/admin/users/${target.id}/debits`, { amount: 101, clientId: newId() });
    expect(response.status).toBe(409);
    expect((await response.json()).message).toContain("100");
    expect((await db.select().from(users).where(eq(users.id, target.id)))[0]!.balance).toBe(100);
  });

  it("не админу — 403, неизвестному клиенту — 404, нулевая сумма — 422", async () => {
    const { db, send, app } = await asAdmin();
    const target = (await loginAs(db, { balance: 100 })).user;
    const plain = await loginAs(db);
    const denied = await app.request(`/api/admin/users/${target.id}/debits`, {
      method: "POST",
      headers: { ...plain.headers, "content-type": "application/json" },
      body: JSON.stringify({ amount: 1, clientId: newId() }),
    });
    expect(denied.status).toBe(403);
    expect((await send("POST", `/api/admin/users/${newId()}/debits`, { amount: 1, clientId: newId() })).status).toBe(404);
    expect((await send("POST", `/api/admin/users/${target.id}/debits`, { amount: 0, clientId: newId() })).status).toBe(422);
  });

  it("человек видит списание в своей истории по-русски вместе с комментарием", async () => {
    const { db, app, send } = await asAdmin();
    const target = await loginAs(db, { balance: 100 });
    await send("POST", `/api/admin/users/${target.user.id}/debits`, { amount: 30, reason: "для своих", clientId: newId() });
    const history = await (await app.request("/api/credits/history", { headers: target.headers })).json();
    expect(history.items[0]).toMatchObject({ title: "Списание администратором", amount: -30, note: "для своих" });
  });
});

describe("событие «каталог изменился»", () => {
  function listen(deps: ReturnType<typeof createTestApp>["deps"], userId: string): AppEvent[] {
    const seen: AppEvent[] = [];
    deps.bus.subscribe(userId, (event) => seen.push(event));
    return seen;
  }
  const catalogEvents = (events: AppEvent[]) => events.filter((event) => event.type === "catalog");

  it("смена набора или валюты клиента — событие ему, а не соседу", async () => {
    const { db, deps, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const neighbour = (await loginAs(db)).user;
    const targetEvents = listen(deps, target.id);
    const neighbourEvents = listen(deps, neighbour.id);
    const keySetId = await createTestKeySet(db, { name: "Другой набор" });

    await send("PATCH", `/api/admin/users/${target.id}`, { keySetId });
    await send("PATCH", `/api/admin/users/${target.id}`, { creditCurrency: "EUR", creditScale: 0.01 });

    expect(catalogEvents(targetEvents)).toHaveLength(2);
    expect(catalogEvents(neighbourEvents)).toHaveLength(0);
  });

  it("блокировка клиента каталог не трогает", async () => {
    const { db, deps, send } = await asAdmin();
    const target = (await loginAs(db)).user;
    const events = listen(deps, target.id);
    await send("PATCH", `/api/admin/users/${target.id}`, { access: "blocked" });
    expect(catalogEvents(events)).toHaveLength(0);
  });

  it("правка, выключение набора — событие всем его клиентам и только им", async () => {
    const { db, deps, send } = await asAdmin();
    const keySetId = await createTestKeySet(db, { name: "Общий" });
    const inSet = (await loginAs(db, { keySetId })).user;
    const alsoInSet = (await loginAs(db, { keySetId })).user;
    const outside = (await loginAs(db)).user;
    const events = [listen(deps, inSet.id), listen(deps, alsoInSet.id), listen(deps, outside.id)];

    const response = await send("PATCH", `/api/admin/key-sets/${keySetId}`, { enabled: false });
    expect(response.status).toBe(200);

    expect(events.map((list) => catalogEvents(list).length)).toEqual([1, 1, 0]);
  });

  it("правки цен — событие всем клиентам", async () => {
    const { db, deps, send } = await asAdmin();
    const first = (await loginAs(db)).user;
    const second = (await loginAs(db)).user;
    const events = [listen(deps, first.id), listen(deps, second.id)];


    await send("PUT", "/api/admin/pricing/elevenlabs", {});

    expect(events.map((list) => catalogEvents(list).length)).toEqual([1, 1]);
  });

  it("смена accessUntil публикует signed-out только когда срок стал строже или уже истёк", async () => {
    const { db, deps, send } = await asAdmin();
    const target = (await loginAs(db, { accessUntil: new Date(Date.now() + 2 * 86_400_000) })).user;
    const events = listen(deps, target.id);
    const signedOuts = () => events.filter((e) => e.type === "signed-out");

    // Продление в будущее и снятие срока не обрывают живой SSE-поток.
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { accessUntil: future(7) })).status).toBe(200);
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { accessUntil: null })).status).toBe(200);
    expect(signedOuts()).toHaveLength(0);

    // Ограничение бессрочного доступа → публикует signed-out.
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { accessUntil: future(7) })).status).toBe(200);
    expect(signedOuts()).toHaveLength(1);

    // Сокращение срока (7 дн. → 1 дн.) → публикует signed-out.
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { accessUntil: future(1) })).status).toBe(200);
    expect(signedOuts()).toHaveLength(2);

    // Срок в прошлом → публикует signed-out.
    const past = new Date(Date.now() - 60_000).toISOString();
    expect((await send("PATCH", `/api/admin/users/${target.id}`, { accessUntil: past })).status).toBe(200);
    expect(signedOuts()).toHaveLength(3);
  });
});
