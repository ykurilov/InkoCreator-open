import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db, Tx } from "@server/db/client";
import { newId } from "@server/db/ids";
import { creditOperations, keySets, users } from "@server/db/schema";
import { createTestApp } from "../helpers/app";
import { createTestKeySet } from "../helpers/key-sets";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Админка при одновременных запросах: набор ключей не исчезает между проверкой и привязкой, последнего админа нельзя
// закрыть, занятый номер операции даёт 409, а не ошибку базы. Гонку задаёт открытая транзакция «соседа»: запрос честно
// встаёт на блокировке и просыпается после её коммита.

const testDb = useTestDatabase();

const future = (days: number) => new Date(Date.now() + days * 86_400_000);

function setup() {
  const db = testDb.current.db;
  const { app } = createTestApp(db);
  const as = (session: { headers: Record<string, string> }) => (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...session.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { db, app, as };
}

/** Ждёт, пока в базе хоть один запрос встанет на чужой блокировке (запрос приложения дошёл до места гонки). */
async function waitUntilSomeoneWaitsForLock(db: Db): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (rows[0]!.waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Открытая транзакция соседа: `work` выполняется в ней, коммит — по `commit()`. */
async function openNeighbour(db: Db, work: (tx: Tx) => Promise<void>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let ready!: () => void;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const finished = db.transaction(async (tx) => {
    await work(tx as Tx);
    ready();
    await released;
  });
  await isReady;
  return {
    async commit() {
      release();
      await finished;
    },
  };
}

describe("привязка набора ключей идёт под блокировкой набора", () => {
  it("набор ушёл в архив, пока запрос ждал, — 409 и клиент не привязан к архивному", async () => {
    const { db, as } = setup();
    const admin = await loginAs(db, { role: "admin" });
    const target = (await loginAs(db)).user;
    const keySetId = await createTestKeySet(db, { name: "Уходит в архив" });
    const neighbour = await openNeighbour(db, async (tx) => {
      await tx.select().from(keySets).where(eq(keySets.id, keySetId)).for("update");
      await tx.update(keySets).set({ archivedAt: new Date(), enabled: false }).where(eq(keySets.id, keySetId));
    });

    const pending = as(admin)("PATCH", `/api/admin/users/${target.id}`, { keySetId });
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    const response = await pending;
    expect(response.status).toBe(409);
    const [after] = await db.select({ keySetId: users.keySetId }).from(users).where(eq(users.id, target.id));
    expect(after!.keySetId).not.toBe(keySetId);
  });

  it("набор удалён, пока запрос ждал, — 404, а не 500 из-за внешнего ключа", async () => {
    const { db, as } = setup();
    const admin = await loginAs(db, { role: "admin" });
    const target = (await loginAs(db)).user;
    const keySetId = await createTestKeySet(db, { name: "Удаляется" });
    const neighbour = await openNeighbour(db, async (tx) => {
      await tx.delete(keySets).where(eq(keySets.id, keySetId));
    });

    const pending = as(admin)("PATCH", `/api/admin/users/${target.id}`, { keySetId });
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    expect((await pending).status).toBe(404);
  });

  it("новый клиент: набор ушёл в архив, пока запрос ждал, — 409 и клиент не создан", async () => {
    const { db, as } = setup();
    const admin = await loginAs(db, { role: "admin" });
    const keySetId = await createTestKeySet(db, { name: "Уходит в архив при создании" });
    const email = `late-${newId()}@test.local`;
    const neighbour = await openNeighbour(db, async (tx) => {
      await tx.select().from(keySets).where(eq(keySets.id, keySetId)).for("update");
      await tx.update(keySets).set({ archivedAt: new Date(), enabled: false }).where(eq(keySets.id, keySetId));
    });

    const pending = as(admin)("POST", "/api/admin/users", { email, password: "длинный-пароль", keySetId });
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    expect((await pending).status).toBe(409);
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });
});

describe("последний админ", () => {
  // Админы соседних тестов этого файла не должны считаться: оставляем их обычными людьми.
  beforeEach(async () => {
    await testDb.current.db.update(users).set({ role: "user" }).where(eq(users.role, "admin"));
  });

  it("админ со сроком не может заблокировать единственного админа без срока", async () => {
    const { db, as } = setup();
    const permanent = await loginAs(db, { role: "admin" });
    const limited = await loginAs(db, { role: "admin", accessUntil: future(30) });

    const response = await as(limited)("PATCH", `/api/admin/users/${permanent.user.id}`, { access: "blocked" });

    expect(response.status).toBe(409);
    const [after] = await db.select({ access: users.access }).from(users).where(eq(users.id, permanent.user.id));
    expect(after!.access).toBe("active");
  });

  it("срок доступа единственному админу без срока — тоже 409", async () => {
    const { db, as } = setup();
    const permanent = await loginAs(db, { role: "admin" });
    const limited = await loginAs(db, { role: "admin", accessUntil: future(30) });

    const response = await as(limited)("PATCH", `/api/admin/users/${permanent.user.id}`, { accessUntil: future(5).toISOString() });

    expect(response.status).toBe(409);
  });

  it("есть другой админ без срока — закрыть можно", async () => {
    const { db, as } = setup();
    const first = await loginAs(db, { role: "admin" });
    const second = await loginAs(db, { role: "admin" });

    const response = await as(first)("PATCH", `/api/admin/users/${second.user.id}`, { access: "blocked" });

    expect(response.status).toBe(200);
  });

  it("двое админов закрывают друг друга одновременно — проходит один запрос, второй 409", async () => {
    const { db, as } = setup();
    const first = await loginAs(db, { role: "admin" });
    const second = await loginAs(db, { role: "admin" });
    // Держим обе строки админов, чтобы оба запроса дошли до проверки и только потом пошли по очереди.
    const neighbour = await openNeighbour(db, async (tx) => {
      await tx.update(users).set({ name: "занят" }).where(eq(users.role, "admin"));
    });

    const pending = Promise.all([
      as(first)("PATCH", `/api/admin/users/${second.user.id}`, { access: "blocked" }),
      as(second)("PATCH", `/api/admin/users/${first.user.id}`, { access: "blocked" }),
    ]);
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    const statuses = (await pending).map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    const admins = await db.select({ access: users.access }).from(users).where(eq(users.role, "admin"));
    expect(admins.filter((admin) => admin.access === "active")).toHaveLength(1);
  });
});

describe("занятый номер операции — 409, а не ошибка базы", () => {
  /** Незавершённая запись операции другого человека с этим номером: запрос приложения встанет на уникальном индексе. */
  async function neighbourWithOperation(db: Db, kind: "grant" | "debit", clientId: string) {
    const owner = (await loginAs(db)).user;
    return openNeighbour(db, async (tx) => {
      await tx.insert(creditOperations).values({
        id: newId(),
        userId: owner.id,
        kind,
        amount: kind === "grant" ? 10 : -10,
        balanceAfter: 0,
        clientId,
      });
    });
  }

  it("начисление с номером, который только что занял другой запрос", async () => {
    const { db, as } = setup();
    const admin = await loginAs(db, { role: "admin" });
    const target = (await loginAs(db)).user;
    const clientId = newId();
    const neighbour = await neighbourWithOperation(db, "grant", clientId);

    const pending = as(admin)("POST", `/api/admin/users/${target.id}/grants`, { amount: 50, clientId });
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    expect((await pending).status).toBe(409);
    const [after] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, target.id));
    expect(after!.balance).toBe(0);
  });

  it("списание с номером, который только что занял другой запрос", async () => {
    const { db, as } = setup();
    const admin = await loginAs(db, { role: "admin" });
    const target = (await loginAs(db, { balance: 100 })).user;
    const clientId = newId();
    const neighbour = await neighbourWithOperation(db, "debit", clientId);

    const pending = as(admin)("POST", `/api/admin/users/${target.id}/debits`, { amount: 30, clientId });
    await waitUntilSomeoneWaitsForLock(db);
    await neighbour.commit();

    expect((await pending).status).toBe(409);
    const [after] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, target.id));
    expect(after!.balance).toBe(100);
  });
});
