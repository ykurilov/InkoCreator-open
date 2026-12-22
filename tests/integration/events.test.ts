import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setPassword } from "@server/access/accounts";
import { createSession, SESSION_COOKIE } from "@server/access/sessions";
import { newId } from "@server/db/ids";
import { generations, providerTasks } from "@server/db/schema";
import { EVENT_BUFFER_SIZE, PING_INTERVAL_MS, STREAM_MAX_MS } from "@server/events/stream";
import { acceptProviderEvents } from "@server/generation/accept";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { sseReader } from "../helpers/sse";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

const openReaders: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const reader of openReaders.splice(0)) await reader.close().catch(() => {});
});

async function setup() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  async function connect(headers: Record<string, string>, lastEventId?: string) {
    const response = await app.request("/api/events", {
      headers: { ...headers, ...(lastEventId !== undefined ? { "last-event-id": lastEventId } : {}) },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = sseReader(response);
    openReaders.push(reader);
    // Поток открыт: первое сообщение — приветственный комментарий.
    expect((await reader.next()).comment).toBe("connected");
    return reader;
  }
  const balanceEvent = (balance: number) => ({ type: "balance" as const, data: { balance, reason: "grant" as const, expiring: { amount: 0, expiresAt: null } } });
  return { db, app, deps, connect, balanceEvent };
}

describe("GET /api/events", () => {
  it("без входа — 401", async () => {
    const { app } = await setup();
    expect((await app.request("/api/events")).status).toBe(401);
  });

  it("поток отдаёт только события своего пользователя, id растут", async () => {
    const { db, deps, connect, balanceEvent } = await setup();
    const alice = await loginAs(db);
    const bob = await loginAs(db);
    const aliceStream = await connect(alice.headers);
    const bobStream = await connect(bob.headers);

    deps.bus.publish(alice.user.id, balanceEvent(1));
    deps.bus.publish(bob.user.id, balanceEvent(2));
    deps.bus.publish(alice.user.id, balanceEvent(3));

    const a1 = await aliceStream.nextEvent();
    const a2 = await aliceStream.nextEvent();
    expect([a1.json.balance, a2.json.balance]).toEqual([1, 3]);
    expect(a1.event).toBe("balance");
    expect(Number(a2.id)).toBeGreaterThan(Number(a1.id));
    expect((await bobStream.nextEvent()).json.balance).toBe(2);
  });

  it("Last-Event-ID досылает пропущенное, пока вкладка была отключена", async () => {
    const { db, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    const first = await connect(user.headers);
    deps.bus.publish(user.user.id, balanceEvent(1));
    const seen = await first.nextEvent();
    await first.close();

    deps.bus.publish(user.user.id, balanceEvent(2));
    deps.bus.publish(user.user.id, balanceEvent(3));

    const again = await connect(user.headers, seen.id);
    expect((await again.nextEvent()).json.balance).toBe(2);
    expect((await again.nextEvent()).json.balance).toBe(3);
    deps.bus.publish(user.user.id, balanceEvent(4));
    expect((await again.nextEvent()).json.balance).toBe(4);
  });

  it("разрыв больше буфера → resync", async () => {
    const { db, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    const first = await connect(user.headers);
    deps.bus.publish(user.user.id, balanceEvent(0));
    const seen = await first.nextEvent();
    await first.close();
    for (let i = 1; i <= EVENT_BUFFER_SIZE + 5; i++) deps.bus.publish(user.user.id, balanceEvent(i));

    const again = await connect(user.headers, seen.id);
    const resync = await again.nextEvent();
    expect(resync.event).toBe("resync");
    expect(resync.json).toEqual({});
    deps.bus.publish(user.user.id, balanceEvent(999));
    const after = await again.nextEvent();
    expect(after.json.balance).toBe(999);
    expect(Number(after.id)).toBeGreaterThan(Number(resync.id));
  });

  it("событие между стартовым ответом и первым подключением досылается по номеру из стартового ответа", async () => {
    const { db, app, deps, balanceEvent } = await setup();
    const user = await loginAs(db);
    const { eventId } = (await (await app.request("/api/bootstrap", { headers: user.headers })).json()) as { eventId: string };
    deps.bus.publish(user.user.id, balanceEvent(7));

    const response = await app.request(`/api/events?lastEventId=${eventId}`, { headers: user.headers });
    const reader = sseReader(response);
    openReaders.push(reader);
    expect((await reader.next()).comment).toBe("connected");
    expect((await reader.nextEvent()).json.balance).toBe(7);
  });

  it("копия с собранной страницей первым делом называет свою сборку — без номера, чтобы не сбить досылку", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db, { clientBuild: "/assets/index-new.js" });
    const user = await loginAs(db);
    const reader = sseReader(await app.request("/api/events", { headers: user.headers }));
    openReaders.push(reader);
    expect((await reader.next()).comment).toBe("connected");
    const build = await reader.nextEvent();
    expect(build.event).toBe("build");
    expect(build.id).toBeUndefined();
    expect(build.json).toEqual({ entry: "/assets/index-new.js" });
  });

  it("без собранной страницы (разработка) сборку не называет", async () => {
    const { db, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    const stream = await connect(user.headers);
    deps.bus.publish(user.user.id, balanceEvent(5));
    expect((await stream.nextEvent()).event).toBe("balance");
  });

  it("после перезапуска сервера (id из прошлой жизни больше текущих) → resync", async () => {
    const { db, connect } = await setup();
    const user = await loginAs(db);
    const stream = await connect(user.headers, "100500");
    expect((await stream.nextEvent()).event).toBe("resync");
  });

  it("пинг раз в 20 с", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { db, connect } = await setup();
    const user = await loginAs(db);
    const stream = await connect(user.headers);
    expect(PING_INTERVAL_MS).toBe(20_000);
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect((await stream.next()).comment).toBe("ping");
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect((await stream.next()).comment).toBe("ping");
  });

  it("блокировка закрывает открытые потоки человека; заново он не подключится", async () => {
    const { db, app, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    const other = await loginAs(db);
    const admin = await loginAs(db, { role: "admin" });
    const stream = await connect(user.headers);
    const otherStream = await connect(other.headers);
    const blocked = await app.request(`/api/admin/users/${user.user.id}`, {
      method: "PATCH",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ access: "blocked" }),
    });
    expect(blocked.status).toBe(200);
    await expect(stream.nextEvent()).rejects.toThrow("поток закрыт");
    // Блокировка гасит сессии: с прежней cookie поток не откроется.
    expect((await app.request("/api/events", { headers: user.headers })).status).toBe(401);
    deps.bus.publish(other.user.id, balanceEvent(5));
    expect((await otherStream.nextEvent()).json.balance).toBe(5);
  });

  it("выход закрывает поток только этой сессии: другие устройства остаются на связи", async () => {
    const { db, app, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    const phone = { cookie: `${SESSION_COOKIE}=${await createSession(db, user.user.id, new Date())}` };
    const stream = await connect(user.headers);
    const phoneStream = await connect(phone);
    expect((await app.request("/api/auth/logout", { method: "POST", headers: user.headers })).status).toBe(200);
    await expect(stream.nextEvent()).rejects.toThrow("поток закрыт");
    deps.bus.publish(user.user.id, balanceEvent(7));
    expect((await phoneStream.nextEvent()).json.balance).toBe(7);
  });

  it("смена своего пароля закрывает потоки других устройств, а свой оставляет", async () => {
    const { db, app, deps, connect, balanceEvent } = await setup();
    const user = await loginAs(db);
    await setPassword(db, user.user.id, "first-password-1");
    // Пароль задан — прежние сессии погашены: два устройства входят заново.
    const sessionCookie = async () => ({ cookie: `${SESSION_COOKIE}=${await createSession(db, user.user.id, new Date())}` });
    const here = await sessionCookie();
    const stream = await connect(here);
    const otherStream = await connect(await sessionCookie());
    const changed = await app.request("/api/auth/password", {
      method: "POST",
      headers: { ...here, "content-type": "application/json" },
      body: JSON.stringify({ currentPassword: "first-password-1", newPassword: "second-password-2" }),
    });
    expect(changed.status).toBe(200);
    await expect(otherStream.nextEvent()).rejects.toThrow("поток закрыт");
    deps.bus.publish(user.user.id, balanceEvent(9));
    expect((await stream.nextEvent()).json.balance).toBe(9);
  });

  it("срок доступа вышел сам по часам — открытый поток закрывается в этот момент", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db, connect } = await setup();
    const user = await loginAs(db, { accessUntil: new Date(Date.now() + 60_000) });
    const stream = await connect(user.headers);
    vi.advanceTimersByTime(60_000);
    await expect(stream.next()).rejects.toThrow("поток закрыт");
  });

  it("админ сдвинул срок доступа — потоки переподключаются и узнают новый срок", async () => {
    const { db, app, connect } = await setup();
    const user = await loginAs(db, { accessUntil: new Date(Date.now() + 24 * 60 * 60_000) });
    const admin = await loginAs(db, { role: "admin" });
    const stream = await connect(user.headers);
    const moved = await app.request(`/api/admin/users/${user.user.id}`, {
      method: "PATCH",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ accessUntil: new Date(Date.now() + 60 * 60_000).toISOString() }),
    });
    expect(moved.status).toBe(200);
    await expect(stream.nextEvent()).rejects.toThrow("поток закрыт");
  });

  it("поток живёт ограниченное время: потом закрывается, и вкладка проходит проверку входа заново", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { db, connect } = await setup();
    const user = await loginAs(db);
    const stream = await connect(user.headers);
    vi.advanceTimersByTime(STREAM_MAX_MS);
    await expect(stream.next()).rejects.toThrow("поток закрыт");
  });

  it("порядок для варианта: result → balance → generation", async () => {
    const { db, app, deps, connect } = await setup();
    const user = await loginAs(db, { balance: 10_000 });
    const created = await (
      await app.request("/api/generations", jsonRequest(user.headers, launchBody({ count: 1 })))
    ).json();
    const [generation] = await db.select().from(generations).where(eq(generations.id, created.generation.id));
    await db.update(generations).set({ status: "running" }).where(eq(generations.id, generation!.id));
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

    const stream = await connect(user.headers);
    await acceptProviderEvents(deps, [
      { kind: "failed", taskId: generation!.providerTaskId, code: "content_rejected", message: "nope" },
    ]);
    const result = await stream.nextEvent();
    expect(result.event).toBe("result");
    expect(result.json).toMatchObject({ id: created.results[0].id, status: "failed", failure: { code: "content_rejected" } });
    const balance = await stream.nextEvent();
    expect(balance.event).toBe("balance");
    expect(balance.json).toEqual({ balance: 10_000, reason: "refund", expiring: { amount: 0, expiresAt: null } });
    const final = await stream.nextEvent();
    expect(final.event).toBe("generation");
    expect(final.json).toMatchObject({
      id: generation!.id,
      status: "failed",
      refunded: created.generation.priceTotal,
      error: { code: "content_rejected" },
    });
  });
});
