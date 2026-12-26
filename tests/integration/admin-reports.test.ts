import { beforeAll, describe, expect, it } from "vitest";
import { newId } from "@server/db/ids";
import * as credits from "@server/credits";
import type { AdminUser, ListUsersResponse } from "@shared/api/admin";
import { createTestApp } from "../helpers/app";
import { createTestKeySet } from "../helpers/key-sets";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Отчёты админки: поиск, фильтры и сортировка списка пользователей, выгрузка CSV. Данные одни на весь файл.
// Сейчас 10.12.2026 12:00 по Москве.

const testDb = useTestDatabase();
const NOW = new Date("2026-12-10T09:00:00Z");
const DAY = 86_400_000;

type Seeded = Awaited<ReturnType<typeof seed>>;
let seeded: Seeded;

async function seed() {
  const db = testDb.current.db;
  const admin = await loginAs(db, { role: "admin", email: "admin@admin.test" });
  const anna = (await loginAs(db, { email: "anna@r.test", name: "Анна", balance: 300 })).user;
  const boris = (await loginAs(db, { email: "boris@r.test", balance: 50 })).user;
  const vera = (await loginAs(db, { email: "vera@r.test", name: "=HYPERLINK(1)", balance: 900 })).user;
  const gleb = (await loginAs(db, { email: "gleb@r.test", access: "blocked" })).user;
  const dina = (await loginAs(db, { email: "dina@r.test", access: "invited" })).user;

  const clock = createManualClock(NOW);
  const { app, deps } = createTestApp(db, { clock });
  // У Анны 100 кредитов сгорят через 3 дня, у Веры — 40 уже сгорели, но она ещё не заходила: админ видит баланс как человек.
  await credits.grant(deps, { userId: anna.id, amount: 100, actorId: admin.user.id, reason: null, clientId: newId(), expiresAt: new Date(NOW.getTime() + 3 * DAY) });
  const earlier = createManualClock(new Date(NOW.getTime() - 10 * DAY));
  await credits.grant({ ...deps, clock: earlier }, { userId: vera.id, amount: 40, actorId: admin.user.id, reason: null, clientId: newId(), expiresAt: new Date(NOW.getTime() - DAY) });

  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...admin.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { app, send, admin: admin.user, anna, boris, vera, gleb, dina };
}

beforeAll(async () => {
  seeded = await seed();
});

async function listUsers(query: string): Promise<ListUsersResponse> {
  const response = await seeded.send("GET", `/api/admin/users?${query}`);
  expect(response.status).toBe(200);
  return response.json();
}

const emails = (users: AdminUser[]) => users.map((user) => user.email);

describe("GET /api/admin/users: фильтры и сортировка", () => {
  it("баланс со сроком: что сгорит и когда; уже сгоревшее в балансе не числится", async () => {
    const { users } = await listUsers("query=r.test");
    const byEmail = new Map(users.map((user) => [user.email, user]));
    expect(byEmail.get("anna@r.test")).toMatchObject({
      balance: 400,
      expiring: { amount: 100, expiresAt: new Date(NOW.getTime() + 3 * DAY).toISOString() },
    });
    expect(byEmail.get("boris@r.test")).toMatchObject({ balance: 50, expiring: { amount: 0, expiresAt: null } });
    expect(byEmail.get("vera@r.test")).toMatchObject({ balance: 900 + 40 - 40, expiring: { amount: 0, expiresAt: null } });
  });

  it("фильтры доступа и роли, счётчик найденных", async () => {
    expect(emails((await listUsers("access=blocked&query=r.test")).users)).toEqual(["gleb@r.test"]);
    expect(emails((await listUsers("access=invited&query=r.test")).users)).toEqual(["dina@r.test"]);
    expect(emails((await listUsers("role=admin")).users)).toEqual(["admin@admin.test"]);
    const all = await listUsers("query=r.test&sort=email_asc");
    expect(emails(all.users)).toEqual(["anna@r.test", "boris@r.test", "dina@r.test", "gleb@r.test", "vera@r.test"]);
    expect(all.total).toBe(5);
    expect(all.limit).toBe(200);
  });

  it("сортировка по балансу и по почте", async () => {
    expect(emails((await listUsers("query=r.test&sort=balance_desc")).users).slice(0, 3)).toEqual(["vera@r.test", "anna@r.test", "boris@r.test"]);
    expect(emails((await listUsers("query=r.test&sort=email_asc")).users)[0]).toBe("anna@r.test");
  });

  it("пагинация через offset и limit: стабильный обход всех страниц без пропусков и дублей", async () => {
    const p1 = await listUsers("query=r.test&sort=email_asc&limit=2&offset=0");
    const p2 = await listUsers("query=r.test&sort=email_asc&limit=2&offset=2");
    const p3 = await listUsers("query=r.test&sort=email_asc&limit=2&offset=4");
    expect(p1.total).toBe(5);
    expect(p1.limit).toBe(2);
    expect(emails(p1.users)).toEqual(["anna@r.test", "boris@r.test"]);
    expect(emails(p2.users)).toEqual(["dina@r.test", "gleb@r.test"]);
    expect(emails(p3.users)).toEqual(["vera@r.test"]);

    const pastEnd = await listUsers("query=r.test&sort=email_asc&offset=200");
    expect(pastEnd.users).toEqual([]);
    expect(pastEnd.total).toBe(5);
    expect(pastEnd.limit).toBe(200);

    expect((await seeded.send("GET", "/api/admin/users?offset=-1")).status).toBe(422);
    expect((await seeded.send("GET", "/api/admin/users?offset=abc")).status).toBe(422);
  });

  it("неизвестное значение фильтра — 422; убранные фильтры тоже не принимаются", async () => {
    expect((await seeded.send("GET", "/api/admin/users?access=gold")).status).toBe(422);
    expect((await seeded.send("GET", "/api/admin/users?sort=random")).status).toBe(422);
    expect((await seeded.send("GET", "/api/admin/users?sort=paid_desc")).status).toBe(422);
  });
});

describe("выгрузки CSV", () => {
  const csvLines = async (response: Response) => {
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="[a-z0-9-]+\.csv"; filename\*=UTF-8''/);
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Метка UTF-8 в начале: без неё Excel читает файл как Windows-1251 и пишет «кракозябры».
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes.slice(3));
    expect(text.endsWith("\r\n")).toBe(true);
    return text.slice(0, -2).split("\r\n");
  };

  it("пользователи — с текущими фильтрами и сортировкой, по-русски, через точку с запятой", async () => {
    const lines = await csvLines(await seeded.send("GET", "/api/admin/users.csv?query=r.test&access=active&sort=balance_desc"));
    expect(lines[0]).toBe("Почта;Имя;Доступ;Роль;Баланс, кредиты;Из них со сроком;Зарегистрирован;Последний вход;Доступ до");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toMatch(/^vera@r\.test;'=HYPERLINK\(1\);Активен;Пользователь;900;0;\d{2}\.\d{2}\.\d{4} \d{2}:\d{2};;$/);
    expect(lines[2]).toMatch(/^anna@r\.test;Анна;Активен;Пользователь;400;100;/);
    expect(lines[3]).toMatch(/^boris@r\.test;;Активен;Пользователь;50;0;/);
  });

  it("убранных выгрузок нет", async () => {
    expect((await seeded.send("GET", "/api/admin/payments.csv?from=2026-11-01&to=2026-12-31")).status).toBe(404);
  });

  it("выгрузка — только для админа", async () => {
    const user = await loginAs(testDb.current.db);
    const response = await seeded.app.request("/api/admin/users.csv", { headers: user.headers });
    expect(response.status).toBe(403);
  });
});

describe("GET /api/admin/users и CSV: фильтры keySetId, access=expired/active и sort=balance_asc", () => {
  it("keySetId=none / <uuid>, access=expired / active (без просроченных), sort=balance_asc (и CSV)", async () => {
    const db = testDb.current.db;
    const marker = `u1f-${newId().slice(0, 8)}`;
    const setA = await createTestKeySet(db, { name: `Набор A ${marker}` });
    const setB = await createTestKeySet(db, { name: `Набор B ${marker}` });

    await loginAs(db, { email: `${marker}-active-set-a@f.test`, keySetId: setA, balance: 250, accessUntil: new Date(NOW.getTime() + 5 * DAY) });
    await loginAs(db, { email: `${marker}-active-none@f.test`, keySetId: null, balance: 10 });
    await loginAs(db, { email: `${marker}-expired@f.test`, keySetId: setB, balance: 120, accessUntil: new Date(NOW.getTime() - DAY) });
    await loginAs(db, { email: `${marker}-blocked-expired@f.test`, access: "blocked", keySetId: null, balance: 0, accessUntil: new Date(NOW.getTime() - DAY) });

    // keySetId=none
    const noSet = await listUsers(`query=${marker}&keySetId=none&sort=email_asc`);
    expect(emails(noSet.users)).toEqual([`${marker}-active-none@f.test`, `${marker}-blocked-expired@f.test`]);

    // keySetId=<uuid>
    const inSetA = await listUsers(`query=${marker}&keySetId=${setA}`);
    expect(emails(inSetA.users)).toEqual([`${marker}-active-set-a@f.test`]);

    // keySetId невалидный → 422
    expect((await seeded.send("GET", `/api/admin/users?query=${marker}&keySetId=not-a-uuid`)).status).toBe(422);

    // access=expired: только active с истёкшим accessUntil (blocked не попадает)
    const expired = await listUsers(`query=${marker}&access=expired`);
    expect(emails(expired.users)).toEqual([`${marker}-expired@f.test`]);
    expect(expired.total).toBe(1);

    // access=active: НЕ включает просроченного!
    const active = await listUsers(`query=${marker}&access=active&sort=email_asc`);
    expect(emails(active.users)).toEqual([`${marker}-active-none@f.test`, `${marker}-active-set-a@f.test`]);
    expect(active.total).toBe(2);

    // sort=balance_asc
    const byBalAsc = await listUsers(`query=${marker}&sort=balance_asc`);
    expect(emails(byBalAsc.users)).toEqual([
      `${marker}-blocked-expired@f.test`,
      `${marker}-active-none@f.test`,
      `${marker}-expired@f.test`,
      `${marker}-active-set-a@f.test`,
    ]);

    // CSV с новыми фильтрами и сортировкой
    const csvResp = await seeded.send("GET", `/api/admin/users.csv?query=${marker}&access=active&sort=balance_asc`);
    expect(csvResp.status).toBe(200);
    const text = new TextDecoder().decode(new Uint8Array(await csvResp.arrayBuffer()).slice(3));
    const lines = text.slice(0, -2).split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(`${marker}-active-none@f.test`);
    expect(lines[2]).toContain(`${marker}-active-set-a@f.test`);

    const csvExpired = await seeded.send("GET", `/api/admin/users.csv?query=${marker}&access=expired&keySetId=${setB}`);
    expect(csvExpired.status).toBe(200);
    const expText = new TextDecoder().decode(new Uint8Array(await csvExpired.arrayBuffer()).slice(3));
    const expLines = expText.slice(0, -2).split("\r\n");
    expect(expLines).toHaveLength(2);
    const expCols = expLines[1]!.split(";");
    expect(expCols[0]).toBe(`${marker}-expired@f.test`);
    expect(expCols[2]).toBe("Доступ истёк");
    expect(expCols[8]).toBe("09.12.2026 12:00");

    // Активный со сроком и бессрочный в CSV
    const activeColsNone = lines[1]!.split(";");
    expect(activeColsNone[2]).toBe("Активен");
    expect(activeColsNone[8]).toBe("");
    const activeColsWithDate = lines[2]!.split(";");
    expect(activeColsWithDate[2]).toBe("Активен");
    expect(activeColsWithDate[8]).toBe("15.12.2026 12:00");
  });
});
