import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { requireAdmin, requireUser } from "@server/access";
import { createAccount, ensureFirstAdmin, setPassword, upsertAdmin } from "@server/access/accounts";
import { SESSION_COOKIE, SESSION_RENEW_AFTER_MS, SESSION_TTL_MS } from "@server/access/sessions";
import { LOGIN_LIMITS } from "@server/access/login-attempts";
import { newId } from "@server/db/ids";
import { sessions, users } from "@server/db/schema";
import type { AppDeps } from "@server/deps";
import { createTestApp, testConfig } from "../helpers/app";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Свой вход: почта и пароль, сессии в Postgres, защита от перебора, срок доступа и блокировка.

const testDb = useTestDatabase();

const PASSWORD = "first-password-1";
const uniqueEmail = (label: string) => `${label}-${newId()}@test.local`;
let lastAddress = 0;
/** Свой адрес у каждого теста: неудачи одного не упираются в предел по адресу у другого. */
const nextAddress = () => `192.0.${Math.floor(++lastAddress / 250)}.${lastAddress % 250}`;
/** Окружение запроса, как его даёт @hono/node-server: адрес сокета клиента. */
const fromSocket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

function setup(overrides: Partial<AppDeps> = {}) {
  const clock = createManualClock(new Date());
  const DEFAULT_ADDRESS = nextAddress();
  const { app, deps } = createTestApp(testDb.current.db, { clock, ...overrides }, (probes, deps) => {
    probes.get("/api/probe/user", requireUser(deps), (c) => c.json(c.var.user));
    probes.get("/api/probe/admin", requireAdmin(deps), (c) => c.json(c.var.user));
    probes.post("/api/probe/write", requireUser(deps), (c) => c.json({ ok: true }));
  });

  const json = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, from = DEFAULT_ADDRESS) =>
    app.request(
      path,
      {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      fromSocket(from),
    );

  /** Вход: cookie сессии из ответа (или null) и сам ответ. `from` — адрес сокета клиента. */
  async function login(email: string, password: string, headers: Record<string, string> = {}, from = DEFAULT_ADDRESS) {
    const response = await json("POST", "/api/auth/login", { email, password }, headers, from);
    const cookie = response.headers.get("set-cookie") ?? "";
    const token = new RegExp(`${SESSION_COOKIE}=([^;]*)`).exec(cookie)?.[1];
    return { response, cookie: token ? `${SESSION_COOKIE}=${token}` : null, setCookie: cookie };
  }

  async function account(values: { role?: "user" | "admin"; name?: string } = {}) {
    const email = uniqueEmail(values.role ?? "user");
    const user = await createAccount(deps.db, { email, password: PASSWORD, ...values });
    return { email, user };
  }

  return { app, deps, clock, json, login, account };
}

const as = (cookie: string | null) => ({ cookie: cookie ?? "" });

describe("вход и выход", () => {
  it("верная почта и пароль — сессия в httpOnly cookie, SameSite=Lax; дальше запросы проходят", async () => {
    const t = setup();
    const { email, user } = await t.account({ name: "Анна" });
    const { response, cookie, setCookie } = await t.login(email.toUpperCase(), PASSWORD);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user: { id: user.id, email, name: "Анна", role: "user" } });
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    // Не production — без Secure: локальный http.
    expect(setCookie).not.toMatch(/Secure/i);

    const probe = await t.app.request("/api/probe/user", { headers: as(cookie) });
    expect(probe.status).toBe(200);
    expect(await probe.json()).toMatchObject({ id: user.id });

    const me = await t.app.request("/api/auth/me", { headers: as(cookie) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { id: user.id, email } });
  });

  it("в production cookie сессии с Secure", async () => {
    const t = setup({ config: testConfig({ nodeEnv: "production" }) });
    const { email } = await t.account();
    const { setCookie } = await t.login(email, PASSWORD);
    expect(setCookie).toMatch(/Secure/i);
  });

  it("в базе лежит не сам токен сессии, а его отпечаток", async () => {
    const t = setup();
    const { email, user } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    const token = decodeURIComponent(cookie!.split("=")[1]!);
    const rows = await t.deps.db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(token);
    expect(JSON.stringify(rows[0])).not.toContain(token);
  });

  it("неверный пароль и неизвестная почта — одинаковый ответ 401 invalid_credentials, без cookie", async () => {
    const t = setup();
    const { email } = await t.account();
    const wrong = await t.login(email, "wrong-password");
    const unknown = await t.login(uniqueEmail("nobody"), "wrong-password");
    for (const attempt of [wrong, unknown]) {
      expect(attempt.response.status).toBe(401);
      expect(await attempt.response.json()).toMatchObject({ error: "invalid_credentials", message: "Неверная почта или пароль" });
      expect(attempt.cookie).toBeNull();
    }
  });

  it("пустые поля — 422", async () => {
    const t = setup();
    expect((await t.json("POST", "/api/auth/login", { email: "", password: "" })).status).toBe(422);
    expect((await t.json("POST", "/api/auth/login", { email: "x@test.local" })).status).toBe(422);
  });

  it("без пароля (старая запись, приглашённый) войти нельзя", async () => {
    const t = setup();
    const email = uniqueEmail("invited");
    await t.deps.db.insert(users).values({ id: newId(), email, access: "invited" });
    expect((await t.login(email, "")).response.status).toBe(422);
    expect((await t.login(email, "any-password-1")).response.status).toBe(401);
  });

  it("без сессии — 401; /api/auth/me — 401", async () => {
    const t = setup();
    expect((await t.app.request("/api/probe/user")).status).toBe(401);
    expect((await t.app.request("/api/probe/user", { headers: as(`${SESSION_COOKIE}=made-up`) })).status).toBe(401);
    const me = await t.app.request("/api/auth/me");
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ error: "unauthenticated" });
  });

  it("выход удаляет сессию: старая cookie больше не пускает", async () => {
    const t = setup();
    const { email, user } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    const events: string[] = [];
    t.deps.bus.subscribe(user.id, (event) => events.push(event.type));
    const logout = await t.app.request("/api/auth/logout", { method: "POST", headers: as(cookie) });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    expect(await t.deps.db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(0);
    expect((await t.app.request("/api/probe/user", { headers: as(cookie) })).status).toBe(401);
    expect(events).toContain("signed-out");
  });

  it("выход без сессии — тоже 200", async () => {
    const t = setup();
    expect((await t.app.request("/api/auth/logout", { method: "POST" })).status).toBe(200);
  });

  it("админ проходит requireAdmin, обычный — 403", async () => {
    const t = setup();
    const admin = await t.account({ role: "admin" });
    const user = await t.account();
    const adminCookie = (await t.login(admin.email, PASSWORD)).cookie;
    const userCookie = (await t.login(user.email, PASSWORD)).cookie;
    expect((await t.app.request("/api/probe/admin", { headers: as(adminCookie) })).status).toBe(200);
    expect((await t.app.request("/api/probe/admin", { headers: as(userCookie) })).status).toBe(403);
  });
});

describe("срок жизни сессии", () => {
  it("сессия кончается через SESSION_TTL_MS без визитов", async () => {
    const t = setup();
    const { email } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    t.clock.advance(SESSION_TTL_MS + 1000);
    expect((await t.app.request("/api/probe/user", { headers: as(cookie) })).status).toBe(401);
  });

  it("визиты продлевают сессию: заходил раз в неделю — не выкидывает", async () => {
    const t = setup();
    const { email } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    for (let week = 0; week < 8; week++) {
      t.clock.advance(7 * 24 * 60 * 60 * 1000);
      const response = await t.app.request("/api/probe/user", { headers: as(cookie) });
      expect(response.status, `неделя ${week + 1}`).toBe(200);
    }
  });

  it("продление пишет cookie заново, но не чаще раза в SESSION_RENEW_AFTER_MS", async () => {
    const t = setup();
    const { email } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    const soon = await t.app.request("/api/probe/user", { headers: as(cookie) });
    expect(soon.headers.get("set-cookie")).toBeNull();
    t.clock.advance(SESSION_RENEW_AFTER_MS + 1000);
    const later = await t.app.request("/api/probe/user", { headers: as(cookie) });
    expect(later.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE}=`));
  });
});

describe("защита от перебора", () => {
  it("после LOGIN_LIMITS.perPair неудач по почте с одного адреса — 429 даже с верным паролем; окно проходит — снова можно", async () => {
    const t = setup();
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) expect((await t.login(email, `wrong-${i}`)).response.status).toBe(401);
    const blocked = await t.login(email, PASSWORD);
    expect(blocked.response.status).toBe(429);
    expect(await blocked.response.json()).toMatchObject({ error: "too_many_attempts" });
    expect(blocked.response.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(blocked.cookie).toBeNull();

    t.clock.advance(LOGIN_LIMITS.windowMs + 1000);
    expect((await t.login(email, PASSWORD)).response.status).toBe(200);
  });

  it("успешный вход обнуляет неудачи по почте", async () => {
    const t = setup();
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair - 1; i++) await t.login(email, `wrong-${i}`);
    expect((await t.login(email, PASSWORD)).response.status).toBe(200);
    for (let i = 0; i < LOGIN_LIMITS.perPair - 1; i++) await t.login(email, `wrong-again-${i}`);
    expect((await t.login(email, PASSWORD)).response.status).toBe(200);
  });

  it("перебор разных почт с одного адреса — 429 после LOGIN_LIMITS.perAddress неудач; другой адрес не задет", async () => {
    const t = setup();
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perAddress; i++) await t.login(uniqueEmail("guess"), "wrong-password", {}, "203.0.113.7");
    expect((await t.login(email, PASSWORD, {}, "203.0.113.7")).response.status).toBe(429);
    expect((await t.login(email, PASSWORD, {}, "198.51.100.1")).response.status).toBe(200);
  });

  it("чужой перебор с одного адреса не запирает почту для хозяина с другого адреса, а вход хозяина не снимает блок атакующего", async () => {
    const t = setup();
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) await t.login(email, `wrong-${i}`, {}, "203.0.113.50");
    expect((await t.login(email, PASSWORD, {}, "203.0.113.50")).response.status).toBe(429);
    expect((await t.login(email, PASSWORD, {}, "198.51.100.50")).response.status).toBe(200);
    // Успешный вход хозяина не сбрасывает счётчик перебора атакующего с другого IP!
    expect((await t.login(email, PASSWORD, {}, "203.0.113.50")).response.status).toBe(429);
  });

  it("перебор одной почты со многих адресов — 429 после LOGIN_LIMITS.perEmail неудач, и с нового адреса тоже", async () => {
    const t = setup();
    const { email } = await t.account();
    expect(LOGIN_LIMITS.perEmail).toBeGreaterThan(LOGIN_LIMITS.perPair);
    for (let i = 0; i < LOGIN_LIMITS.perEmail; i++) await t.login(email, "wrong-password", {}, `10.9.${Math.floor(i / 200)}.${i % 200}`);
    expect((await t.login(email, PASSWORD, {}, "198.51.100.77")).response.status).toBe(429);
  });

  it("параллельные неверные попытки не проскакивают мимо предела", async () => {
    const t = setup();
    const { email } = await t.account();
    const results = await Promise.all(
      Array.from({ length: LOGIN_LIMITS.perPair * 3 }, (_, i) => t.login(email, `wrong-${i}`).then((r) => r.response.status)),
    );
    expect(results.filter((status) => status === 401).length).toBeLessThanOrEqual(LOGIN_LIMITS.perPair);
    expect(results.filter((status) => status === 429).length).toBeGreaterThanOrEqual(LOGIN_LIMITS.perPair * 2);
  });

  it("параллельный подбор текущего пароля при смене тоже упирается в предел", async () => {
    const t = setup();
    const { email } = await t.account();
    const cookie = (await t.login(email, PASSWORD)).cookie;
    const results = await Promise.all(
      Array.from({ length: LOGIN_LIMITS.perPair * 3 }, (_, i) =>
        Promise.resolve(t.json("POST", "/api/auth/password", { currentPassword: `wrong-${i}-x`, newPassword: "second-password-2" }, as(cookie))).then(
          (r) => r.status,
        ),
      ),
    );
    expect(results.filter((status) => status === 400).length).toBeLessThanOrEqual(LOGIN_LIMITS.perPair);
    expect(results.filter((status) => status === 429).length).toBeGreaterThanOrEqual(LOGIN_LIMITS.perPair * 2);
  });

  it("без TRUST_PROXY заголовок X-Real-IP не меняет адрес: подставной адрес не обходит предел", async () => {
    const t = setup();
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) await t.login(email, `wrong-${i}`, { "x-real-ip": `198.18.0.${i}` });
    expect((await t.login(email, PASSWORD, { "x-real-ip": "198.18.1.1" })).response.status).toBe(429);
  });

  it("с TRUST_PROXY адрес берётся из X-Real-IP, который ставит Nginx", async () => {
    const t = setup({ config: testConfig({ trustProxy: true }) });
    const { email } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) await t.login(email, `wrong-${i}`, { "x-real-ip": "198.18.2.1" });
    expect((await t.login(email, PASSWORD, { "x-real-ip": "198.18.2.1" })).response.status).toBe(429);
    expect((await t.login(email, PASSWORD, { "x-real-ip": "198.18.2.2" })).response.status).toBe(200);
  });

  it("пароль от админа и `admin:create` стирают неудачи этой почты", async () => {
    const t = setup();
    const admin = await t.account({ role: "admin" });
    const adminCookie = (await t.login(admin.email, PASSWORD)).cookie;
    const { email, user } = await t.account();
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) await t.login(email, `wrong-${i}`);
    expect((await t.login(email, PASSWORD)).response.status).toBe(429);
    const reset = await t.json("POST", `/api/admin/users/${user.id}/password`, { password: "fresh-password-1" }, as(adminCookie));
    expect(reset.status).toBe(200);
    expect((await t.login(email, "fresh-password-1")).response.status).toBe(200);

    const boss = uniqueEmail("boss");
    await upsertAdmin(t.deps.db, boss, "boss-password-1");
    for (let i = 0; i < LOGIN_LIMITS.perPair; i++) await t.login(boss, `wrong-${i}`);
    expect((await t.login(boss, "boss-password-1")).response.status).toBe(429);
    await upsertAdmin(t.deps.db, boss, "boss-password-2");
    expect((await t.login(boss, "boss-password-2")).response.status).toBe(200);
  });
});

describe("срок доступа и блокировка", () => {
  it("срок доступа прошёл — вход и запросы отвечают 403 access_expired с понятным текстом; выход работает", async () => {
    const t = setup();
    const { email, user } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    await t.deps.db.update(users).set({ accessUntil: new Date(t.clock.ms() + 60_000) }).where(eq(users.id, user.id));
    expect((await t.app.request("/api/probe/user", { headers: as(cookie) })).status).toBe(200);

    t.clock.advance(2 * 60_000);
    const probe = await t.app.request("/api/probe/user", { headers: as(cookie) });
    expect(probe.status).toBe(403);
    expect(await probe.json()).toMatchObject({ error: "access_expired", message: "Доступ закончился, обратитесь к администратору" });
    expect((await t.app.request("/api/auth/me", { headers: as(cookie) })).status).toBe(403);

    const relogin = await t.login(email, PASSWORD);
    expect(relogin.response.status).toBe(403);
    expect(await relogin.response.json()).toMatchObject({ error: "access_expired" });
    expect(relogin.cookie).toBeNull();

    expect((await t.app.request("/api/auth/logout", { method: "POST", headers: as(cookie) })).status).toBe(200);
  });

  it("срок продлили — снова пускает", async () => {
    const t = setup();
    const { email, user } = await t.account();
    await t.deps.db.update(users).set({ accessUntil: new Date(t.clock.ms() - 1000) }).where(eq(users.id, user.id));
    expect((await t.login(email, PASSWORD)).response.status).toBe(403);
    await t.deps.db.update(users).set({ accessUntil: null }).where(eq(users.id, user.id));
    expect((await t.login(email, PASSWORD)).response.status).toBe(200);
  });

  it("заблокированный — 403 access_blocked при входе", async () => {
    const t = setup();
    const { email, user } = await t.account();
    await t.deps.db.update(users).set({ access: "blocked" }).where(eq(users.id, user.id));
    const attempt = await t.login(email, PASSWORD);
    expect(attempt.response.status).toBe(403);
    expect(await attempt.response.json()).toMatchObject({ error: "access_blocked", message: "Доступ закрыт, обратитесь к администратору" });
  });
});

describe("смена пароля", () => {
  it("свой пароль: нужен текущий; после смены прочие сессии гаснут, эта остаётся, вход — по новому", async () => {
    const t = setup();
    const { email } = await t.account();
    const here = (await t.login(email, PASSWORD)).cookie;
    const elsewhere = (await t.login(email, PASSWORD)).cookie;

    const wrong = await t.json("POST", "/api/auth/password", { currentPassword: "nope-nope-1", newPassword: "second-password-2" }, as(here));
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: "invalid_credentials" });

    const short = await t.json("POST", "/api/auth/password", { currentPassword: PASSWORD, newPassword: "short" }, as(here));
    expect(short.status).toBe(422);

    const changed = await t.json("POST", "/api/auth/password", { currentPassword: PASSWORD, newPassword: "second-password-2" }, as(here));
    expect(changed.status).toBe(200);

    expect((await t.app.request("/api/probe/user", { headers: as(elsewhere) })).status).toBe(401);
    expect((await t.app.request("/api/probe/user", { headers: as(here) })).status).toBe(200);
    expect((await t.login(email, PASSWORD)).response.status).toBe(401);
    expect((await t.login(email, "second-password-2")).response.status).toBe(200);
  });
});

describe("админ управляет клиентами", () => {
  async function withAdmin() {
    const t = setup();
    const admin = await t.account({ role: "admin" });
    const cookie = (await t.login(admin.email, PASSWORD)).cookie;
    const send = (method: string, path: string, body?: unknown) => t.json(method, path, body, as(cookie));
    return { ...t, admin, send };
  }

  it("создаёт клиента с паролем и именем — клиент сразу входит", async () => {
    const t = await withAdmin();
    const email = uniqueEmail("Client").replace("client", "Client");
    const created = await t.send("POST", "/api/admin/users", { email, password: "client-password-1", name: "Борис" });
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body.user).toMatchObject({ email: email.toLowerCase(), name: "Борис", access: "active", role: "user", accessUntil: null });
    expect(JSON.stringify(body)).not.toContain("client-password-1");
    expect((await t.login(email, "client-password-1")).response.status).toBe(200);
  });

  it("почта уже занята — 409; короткий пароль — 422", async () => {
    const t = await withAdmin();
    const email = uniqueEmail("dup");
    expect((await t.send("POST", "/api/admin/users", { email, password: "client-password-1" })).status).toBe(201);
    expect((await t.send("POST", "/api/admin/users", { email, password: "client-password-2" })).status).toBe(409);
    expect((await t.send("POST", "/api/admin/users", { email: uniqueEmail("short"), password: "short" })).status).toBe(422);
  });

  it("меняет пароль клиенту — все его сессии гаснут", async () => {
    const t = await withAdmin();
    const client = await t.account();
    const cookie = (await t.login(client.email, PASSWORD)).cookie;
    const response = await t.send("POST", `/api/admin/users/${client.user.id}/password`, { password: "reset-password-9" });
    expect(response.status).toBe(200);
    expect((await t.app.request("/api/probe/user", { headers: as(cookie) })).status).toBe(401);
    expect((await t.login(client.email, "reset-password-9")).response.status).toBe(200);
  });

  it("приглашённый без пароля после пароля от админа становится активным", async () => {
    const t = await withAdmin();
    const email = uniqueEmail("old-invite");
    const id = newId();
    await t.deps.db.insert(users).values({ id, email, access: "invited" });
    expect((await t.send("POST", `/api/admin/users/${id}/password`, { password: "fresh-password-1" })).status).toBe(200);
    const [row] = await t.deps.db.select().from(users).where(eq(users.id, id));
    expect(row!.access).toBe("active");
    expect((await t.login(email, "fresh-password-1")).response.status).toBe(200);
  });

  it("блокировка гасит все сессии клиента; разблокировка пускает снова", async () => {
    const t = await withAdmin();
    const client = await t.account();
    const cookie = (await t.login(client.email, PASSWORD)).cookie;
    expect((await t.send("PATCH", `/api/admin/users/${client.user.id}`, { access: "blocked" })).status).toBe(200);
    expect(await t.deps.db.select().from(sessions).where(eq(sessions.userId, client.user.id))).toHaveLength(0);
    expect((await t.app.request("/api/probe/user", { headers: as(cookie) })).status).toBe(401);
    expect((await t.login(client.email, PASSWORD)).response.status).toBe(403);
    expect((await t.send("PATCH", `/api/admin/users/${client.user.id}`, { access: "active" })).status).toBe(200);
    expect((await t.login(client.email, PASSWORD)).response.status).toBe(200);
  });

  it("задаёт срок доступа датой и снимает его (бессрочно)", async () => {
    const t = await withAdmin();
    const client = await t.account();
    const until = new Date(t.clock.ms() + 24 * 60 * 60 * 1000).toISOString();
    const set = await t.send("PATCH", `/api/admin/users/${client.user.id}`, { accessUntil: until });
    expect(set.status).toBe(200);
    expect((await set.json()).user.accessUntil).toBe(until);

    t.clock.advance(2 * 24 * 60 * 60 * 1000);
    expect((await t.login(client.email, PASSWORD)).response.status).toBe(403);

    const cleared = await t.send("PATCH", `/api/admin/users/${client.user.id}`, { accessUntil: null });
    expect((await cleared.json()).user.accessUntil).toBeNull();
    expect((await t.login(client.email, PASSWORD)).response.status).toBe(200);
  });

  it("себя заблокировать или ограничить сроком нельзя", async () => {
    const t = await withAdmin();
    expect((await t.send("PATCH", `/api/admin/users/${t.admin.user.id}`, { access: "blocked" })).status).toBe(409);
    const past = new Date(t.clock.ms() - 1000).toISOString();
    expect((await t.send("PATCH", `/api/admin/users/${t.admin.user.id}`, { accessUntil: past })).status).toBe(409);
    // И срок в будущем тоже: он кончится, и админ сам себя не вернёт.
    const later = new Date(t.clock.ms() + 30 * 24 * 60 * 60 * 1000).toISOString();
    expect((await t.send("PATCH", `/api/admin/users/${t.admin.user.id}`, { accessUntil: later })).status).toBe(409);
    expect((await t.send("PATCH", `/api/admin/users/${t.admin.user.id}`, { accessUntil: null })).status).toBe(200);
  });
});

describe("первый админ из ADMIN_EMAIL и ADMIN_PASSWORD", () => {
  it("админов нет — создаётся админ, он входит; повторный запуск ничего не меняет", async () => {
    const db = testDb.current.db;
    // В общей базе файла уже есть админы из других тестов: берём чистую картину — снимаем роль у всех.
    await db.update(users).set({ role: "user" });
    const email = uniqueEmail("Boss");
    const config = testConfig({ firstAdmin: { email: email.toLowerCase(), password: "boss-password-1" } });
    const t = setup({ config });
    expect(await ensureFirstAdmin(t.deps)).toBe("created");
    expect((await t.login(email, "boss-password-1")).response.status).toBe(200);
    expect(await ensureFirstAdmin(t.deps)).toBe("exists");
    const admins = await db.select().from(users).where(eq(users.role, "admin"));
    expect(admins).toHaveLength(1);
  });

  it("две копии стартуют разом — обе живы, админ один", async () => {
    const db = testDb.current.db;
    await db.update(users).set({ role: "user" });
    const email = uniqueEmail("twin");
    const t = setup({ config: testConfig({ firstAdmin: { email, password: "twin-password-1" } }) });
    const results = await Promise.all([ensureFirstAdmin(t.deps), ensureFirstAdmin(t.deps)]);
    expect(results).toContain("created");
    expect(await db.select().from(users).where(eq(users.role, "admin"))).toHaveLength(1);
  });

  it("админ уже есть — переменные не трогают базу", async () => {
    const t = setup();
    await t.account({ role: "admin" });
    const email = uniqueEmail("late");
    const deps = { ...t.deps, config: testConfig({ firstAdmin: { email, password: "late-password-1" } }) };
    expect(await ensureFirstAdmin(deps)).toBe("exists");
    expect(await t.deps.db.select().from(users).where(eq(users.email, email))).toHaveLength(0);
  });

  it("админов нет и переменных нет — пропуск", async () => {
    const db = testDb.current.db;
    await db.update(users).set({ role: "user" });
    const t = setup();
    expect(await ensureFirstAdmin(t.deps)).toBe("skipped");
  });

  it("почта уже есть у клиента — он становится админом с этим паролем", async () => {
    const db = testDb.current.db;
    const t = setup();
    const client = await t.account();
    await db.update(users).set({ role: "user" });
    const deps = { ...t.deps, config: testConfig({ firstAdmin: { email: client.email, password: "promoted-password-1" } }) };
    expect(await ensureFirstAdmin(deps)).toBe("promoted");
    const cookie = (await t.login(client.email, "promoted-password-1")).cookie;
    expect((await t.app.request("/api/probe/admin", { headers: as(cookie) })).status).toBe(200);
  });
});

describe("защита от подделки запросов с чужих сайтов", () => {
  it("меняющий запрос с чужим Origin — 403, со своим или без Origin — проходит", async () => {
    const t = setup();
    const { email } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    const write = (headers: Record<string, string>) =>
      t.app.request("http://studio.test/api/probe/write", { method: "POST", headers: { ...as(cookie), ...headers } });
    const foreign = await write({ origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ error: "forbidden" });
    expect((await write({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await write({ origin: "http://studio.test" })).status).toBe(200);
    expect((await write({ "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await write({})).status).toBe(200);
  });

  it("вход с чужого сайта тоже отклоняется", async () => {
    const t = setup();
    const { email } = await t.account();
    const response = await t.app.request("http://studio.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(response.status).toBe(403);
  });

  it("X-Forwarded-Host учитывается только при TRUST_PROXY=1 (и берётся первый хост)", async () => {
    // Без trustProxy подделанный X-Forwarded-Host не пропускает чужой Origin
    const untrusted = setup({ config: testConfig({ trustProxy: false }) });
    const u1 = await untrusted.account();
    const c1 = (await untrusted.login(u1.email, PASSWORD)).cookie;
    const spoofed = await untrusted.app.request("http://studio.test/api/probe/write", {
      method: "POST",
      headers: { ...as(c1), origin: "https://evil.example", "x-forwarded-host": "evil.example" },
    });
    expect(spoofed.status).toBe(403);

    // С trustProxy=true первый хост из X-Forwarded-Host считается своим, а чужой Origin по-прежнему отклоняется
    const trusted = setup({ config: testConfig({ trustProxy: true }) });
    const u2 = await trusted.account();
    const c2 = (await trusted.login(u2.email, PASSWORD)).cookie;
    const viaProxy = await trusted.app.request("http://127.0.0.1:3000/api/probe/write", {
      method: "POST",
      headers: { ...as(c2), origin: "https://studio.example", "x-forwarded-host": "studio.example, proxy.internal" },
    });
    expect(viaProxy.status).toBe(200);

    const badOrigin = await trusted.app.request("http://127.0.0.1:3000/api/probe/write", {
      method: "POST",
      headers: { ...as(c2), origin: "https://evil.example", "x-forwarded-host": "studio.example" },
    });
    expect(badOrigin.status).toBe(403);
  });
});

describe("гонки при смене пароля, блокировке и входе", () => {
  it("setPassword не разблокирует blocked-пользователя и в гонке с блокировкой не перезаписывает blocked на active", async () => {
    const t = setup();
    const { user } = await t.account();
    await t.deps.db.update(users).set({ access: "blocked" }).where(eq(users.id, user.id));
    await setPassword(t.deps.db, user.id, "new-password-blocked-1");
    const [afterBlocked] = await t.deps.db.select().from(users).where(eq(users.id, user.id));
    expect(afterBlocked!.access).toBe("blocked");

    // Гонка: пользователь был invited; транзакция админа блокирует его (держит FOR UPDATE), а setPassword ждёт эту блокировку.
    const invitedId = newId();
    const invitedEmail = uniqueEmail("invited-race");
    await t.deps.db.insert(users).values({ id: invitedId, email: invitedEmail, access: "invited" });
    const blocker = await testDb.current.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [invitedId]);
      const setting = setPassword(t.deps.db, invitedId, "invited-pass-1");
      await new Promise((r) => setTimeout(r, 80));
      await blocker.query("UPDATE users SET access = 'blocked' WHERE id = $1", [invitedId]);
      await blocker.query("COMMIT");
      const updated = await setting;
      expect(updated!.access).toBe("blocked");
      const [finalRow] = await t.deps.db.select().from(users).where(eq(users.id, invitedId));
      expect(finalRow!.access).toBe("blocked");
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
  });

  it("вход в гонке со сменой пароля не создаёт сессию по старому паролю (401)", async () => {
    const t = setup();
    const { email, user } = await t.account();
    // Транзакция держит FOR UPDATE на строке пользователя, пока login проходит verifyPassword;
    // затем меняет passwordHash и коммитит — login должен перепроверить passwordHash и вернуть 401 без сессии!
    const changer = await testDb.current.pool.connect();
    try {
      await changer.query("BEGIN");
      await changer.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [user.id]);
      const loggingIn = t.login(email, PASSWORD);
      // Ждём, пока signIn завершит scrypt и встанет на FOR UPDATE (или если нет FOR UPDATE — успеет проскочить и создать сессию!)
      await new Promise((r) => setTimeout(r, 250));
      await changer.query("UPDATE users SET password_hash = $1 WHERE id = $2", ["scrypt$replaced$hash", user.id]);
      await changer.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
      await changer.query("COMMIT");

      const attempt = await loggingIn;
      expect(attempt.response.status).toBe(401);
      expect(attempt.cookie).toBeNull();
      expect(await t.deps.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    } finally {
      await changer.query("ROLLBACK").catch(() => {});
      changer.release();
    }
  });

  it("вход в гонке с блокировкой пользователя не создаёт сессию (403 access_blocked)", async () => {
    const t = setup();
    const { email, user } = await t.account();
    const blocker = await testDb.current.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [user.id]);
      const loggingIn = t.login(email, PASSWORD);
      await new Promise((r) => setTimeout(r, 250));
      await blocker.query("UPDATE users SET access = 'blocked' WHERE id = $1", [user.id]);
      await blocker.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
      await blocker.query("COMMIT");

      const attempt = await loggingIn;
      expect(attempt.response.status).toBe(403);
      expect(attempt.cookie).toBeNull();
      expect(await t.deps.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
  });

  it("смена своего пароля в гонке со сбросом админа не перетирает пароль админа и возвращает 401", async () => {
    const t = setup();
    const { email, user } = await t.account();
    const { cookie } = await t.login(email, PASSWORD);
    // Заранее обновляем lastSeenAt, чтобы requireUser не вставал на UPDATE users раньше verifyPassword
    await t.deps.db.update(users).set({ lastSeenAt: t.clock.now() }).where(eq(users.id, user.id));
    const adminHash = "scrypt$adminreset$hash";
    const blocker = await testDb.current.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [user.id]);
      const changing = t.json("POST", "/api/auth/password", { currentPassword: PASSWORD, newPassword: "user-new-pass-1" }, as(cookie));
      // Ждём, пока POST /api/auth/password пройдёт verifyPassword и встанет на FOR UPDATE внутри setPassword
      await new Promise((r) => setTimeout(r, 250));
      await blocker.query("UPDATE users SET password_hash = $1 WHERE id = $2", [adminHash, user.id]);
      await blocker.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
      await blocker.query("COMMIT");

      const res = await changing;
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "unauthenticated" });
      const [row] = await t.deps.db.select().from(users).where(eq(users.id, user.id));
      expect(row!.passwordHash).toBe(adminHash);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
  });

  it("10 параллельных неудачных попыток входа не обходят лимит в 5 попыток (остальные получают 429)", async () => {
    const t = setup();
    const { email } = await t.account();
    const address = nextAddress();
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => t.login(email, `wrong-pass-${i}`, {}, address)),
    );
    const statuses = responses.map((r) => r.response.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(LOGIN_LIMITS.perPair);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10 - LOGIN_LIMITS.perPair);
  });
});
