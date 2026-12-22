import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as credits from "@server/credits";
import { withTransaction } from "@server/db/client";
import { newId, newProviderTaskId } from "@server/db/ids";
import { aliveCopies, COPY_LOCK_SPACE, createNotifier, type Notifier } from "@server/db/notify";
import { generations, keySets, providerTasks } from "@server/db/schema";
import { createPostgresEventBus } from "@server/events/bus";
import type { AppEvent } from "@server/events/types";
import { acceptProviderEvents } from "@server/generation/accept";
import { announceWork, createGenerationJobs } from "@server/generation/jobs";
import { createKeySetRegistry } from "@server/key-sets/registry";
import { cipherOf, insertKeySet } from "@server/key-sets/repo";
import { createFakeProvider } from "@server/providers/fake";
import { bindServiceSettingsNotifier, loadServiceSettings, updateServiceSettings } from "@server/service-settings";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { sseReader } from "../helpers/sse";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Две копии сервера на одной базе: событие, случившееся в одной, доходит до вкладок и агента, подключённых к другой.

const testDb = useTestDatabase();
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

/** `name` — имя соединения в PostgreSQL: по нему тест обрывает LISTEN этой копии. */
async function notifier(name?: string): Promise<Notifier> {
  const url = new URL(testDb.current.url);
  if (name) url.searchParams.set("application_name", name);
  const created = createNotifier(url.toString());
  cleanups.push(() => created.close());
  await created.ready();
  return created;
}

/** Копия сервера: своё приложение, своя шина поверх общего PostgreSQL. */
async function copy(name?: string) {
  const signals = await notifier(name);
  const bus = createPostgresEventBus(signals);
  const { app, deps } = createTestApp(testDb.current.db, { bus });
  async function connect(headers: Record<string, string>, lastEventId?: string) {
    const response = await app.request("/api/events", {
      headers: { ...headers, ...(lastEventId !== undefined ? { "last-event-id": lastEventId } : {}) },
    });
    expect(response.status).toBe(200);
    const reader = sseReader(response);
    cleanups.push(() => reader.close());
    expect((await reader.next()).comment).toBe("connected");
    return reader;
  }
  return { app, deps, bus, signals, connect };
}

const balanceEvent = (balance: number): AppEvent => ({ type: "balance", data: { balance, reason: "grant", expiring: { amount: 0, expiresAt: null } } });

describe("шина событий через PostgreSQL", () => {
  it("событие копии A получают подписчики копии B; у самой A — ровно один раз; порядок сохраняется", async () => {
    const a = await copy();
    const b = await copy();
    const user = await loginAs(testDb.current.db);
    const onA: number[] = [];
    const onB: number[] = [];
    a.bus.subscribe(user.user.id, (event) => event.type === "balance" && onA.push(event.data.balance));
    b.bus.subscribe(user.user.id, (event) => event.type === "balance" && onB.push(event.data.balance));

    for (let i = 1; i <= 30; i++) a.bus.publish(user.user.id, balanceEvent(i));
    const expected = Array.from({ length: 30 }, (_, i) => i + 1);
    await vi.waitFor(() => expect(onB).toEqual(expected));
    expect(onA).toEqual(expected);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onA).toEqual(expected);
  });

  it("вкладка подключена к копии B, генерация закончилась в копии A — событие приходит во вкладку", async () => {
    const a = await copy();
    const b = await copy();
    const user = await loginAs(testDb.current.db);
    const tab = await b.connect(user.headers);
    a.bus.publish(user.user.id, balanceEvent(77));
    const event = await tab.nextEvent();
    expect(event).toMatchObject({ event: "balance", json: { balance: 77 } });
  });

  it("вкладка переподключилась от копии A к копии B с Last-Event-ID — ничего не теряется: досылка или resync", async () => {
    const a = await copy();
    const user = await loginAs(testDb.current.db);
    const tab = await a.connect(user.headers);
    // Копия B запускается позже: событие 1 прошло до неё.
    a.bus.publish(user.user.id, balanceEvent(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = await copy();
    a.bus.publish(user.user.id, balanceEvent(2));
    a.bus.publish(user.user.id, balanceEvent(3));
    a.bus.publish(user.user.id, balanceEvent(4));
    const seen: { id?: string; balance: number }[] = [];
    for (let i = 0; i < 3; i++) {
      const event = await tab.nextEvent();
      seen.push({ id: event.id, balance: event.json.balance });
    }
    // Вкладка успела получить 1, 2 и 3; 4 ещё в пути — тут копия A ушла.
    expect(seen.map((e) => e.balance)).toEqual([1, 2, 3]);
    // Событие 4 доходит до копии B через PostgreSQL.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const again = await b.connect(user.headers, seen.at(-1)!.id);
    const first = await again.nextEvent();
    // Либо копия B досылает именно 4, либо честно просит перечитать всё.
    if (first.event === "resync") expect(first.json).toEqual({});
    else expect(first).toMatchObject({ event: "balance", json: { balance: 4 } });
  });

  it("генерацию принимает копия A — вкладка, подключённая к копии B, сразу получает её итог", async () => {
    const a = await copy();
    const b = await copy();
    const user = await loginAs(testDb.current.db, { balance: 10_000 });
    const launched = await a.app.request("/api/generations", jsonRequest(user.headers, launchBody({ count: 1 })));
    expect(launched.status).toBe(201);
    const id = (await launched.json()).generation.id as string;
    const [generation] = await testDb.current.db.update(generations).set({ status: "running" }).where(eq(generations.id, id)).returning();
    await testDb.current.db.insert(providerTasks).values({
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
    const tab = await b.connect(user.headers);

    await acceptProviderEvents(a.deps, [{ kind: "failed", taskId: generation!.providerTaskId, code: "content_rejected", message: "отказ" }]);

    const seen: { event?: string; json: Record<string, unknown> }[] = [];
    for (let i = 0; i < 3; i++) seen.push(await tab.nextEvent(3000));
    expect(seen.map((e) => e.event)).toEqual(["result", "balance", "generation"]);
    expect(seen[2]!.json).toMatchObject({ id, status: "failed" });
  });

  it("запуск принят копией, чьи фоновые задачи остановлены, — генерацию отправляет другая копия", async () => {
    const a = await copy();
    const b = await copy();
    const user = await loginAs(testDb.current.db, { balance: 10_000 });
    const fake = createFakeProvider();
    const clock = createManualClock(new Date());
    const jobs = createGenerationJobs({ ...b.deps, provider: fake, timers: createManualTimers(clock), signals: b.signals });
    cleanups.push(() => jobs.stop());
    await jobs.start();

    const launched = await a.app.request("/api/generations", jsonRequest(user.headers, launchBody({ count: 1 })));
    expect(launched.status).toBe(201);
    const id = (await launched.json()).generation.id as string;
    announceWork(a.signals);

    await vi.waitFor(async () => {
      const [row] = await testDb.current.db.select().from(generations).where(eq(generations.id, id));
      expect(row!.status).toBe("running");
    });
    expect(fake.submitted).toHaveLength(1);
  });
});

describe("обрыв соединения сигналов", () => {
  it("после переподключения подписчик узнаёт об обрыве: сигналы за это время могли пропасть", async () => {
    const url = new URL(testDb.current.url);
    const name = `notify-${crypto.randomUUID().slice(0, 8)}`;
    url.searchParams.set("application_name", name);
    const signals = createNotifier(url.toString());
    cleanups.push(() => signals.close());
    await signals.ready();
    const reconnected = vi.fn();
    signals.onReconnect(reconnected);

    await testDb.current.pool.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [name]);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  it("после переподключения вкладки копии получают resync: события других копий за обрыв могли пропасть", async () => {
    const name = `notify-${crypto.randomUUID().slice(0, 8)}`;
    const b = await copy(name);
    const user = await loginAs(testDb.current.db);
    const tab = await b.connect(user.headers);

    await testDb.current.pool.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [name]);
    expect(await tab.nextEvent(5000)).toMatchObject({ event: "resync", json: {} });
  });
});

describe("жива ли другая копия", () => {
  const alive = (ids: string[]) => aliveCopies(testDb.current.db, ids);

  it("жива, пока открыто её соединение сигналов; закрыто — нет; одним запросом на несколько копий", async () => {
    const a = await notifier();
    const b = await notifier();
    const closed = await notifier();
    await closed.close();
    const unknown = crypto.randomUUID();

    expect(await alive([a.instanceId, b.instanceId, closed.instanceId, unknown])).toEqual(new Set([a.instanceId, b.instanceId]));
    expect(await alive([])).toEqual(new Set());
    await b.close();
    expect(await alive([a.instanceId, b.instanceId])).toEqual(new Set([a.instanceId]));
  });

  it("соединение сигналов переподключилось — копия снова видна живой", async () => {
    const name = `notify-${crypto.randomUUID().slice(0, 8)}`;
    const other = await notifier(name);
    const reconnected = vi.fn();
    other.onReconnect(reconnected);
    await testDb.current.pool.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [name]);
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(await alive([other.instanceId])).toEqual(new Set([other.instanceId]));
  });

  it("отметку копии держит прежнее, полуоткрытое соединение: подключение не висит, сигналы идут", async () => {
    const instanceId = crypto.randomUUID();
    const stale = await testDb.current.pool.connect();
    stale.on("error", () => {});
    cleanups.push(async () => stale.release(true));
    await stale.query("select pg_advisory_lock($1, hashtext($2))", [COPY_LOCK_SPACE, instanceId]);

    const url = new URL(testDb.current.url);
    const signals = createNotifier(url.toString(), { instanceId });
    cleanups.push(() => signals.close());
    let ready = false;
    void signals.ready().then(() => (ready = true));
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 8000 });
    const listener = await notifier();
    const got = vi.fn();
    listener.listen("copy_probe", got);
    await listener.ready();
    signals.notify("copy_probe", "x");
    await vi.waitFor(() => expect(got).toHaveBeenCalledWith("x"), { timeout: 5000 });
    expect(await alive([instanceId])).toEqual(new Set([instanceId]));
  });
});

describe("разделитель instanceId|payload в notify.ts и сброс кэшей между копиями", () => {
  it("разная длина instanceId у отправителя и получателя не обрезает полезную нагрузку, а старый формат UUID-36 без | продолжает читаться", async () => {
    const url = new URL(testDb.current.url);
    const shortSender = createNotifier(url.toString(), { instanceId: "short-a" });
    const longReceiver = createNotifier(url.toString(), { instanceId: "very-long-instance-name-b-123456" });
    cleanups.push(() => shortSender.close(), () => longReceiver.close());
    await Promise.all([shortSender.ready(), longReceiver.ready()]);

    const received: string[] = [];
    longReceiver.listen("delim_probe", (payload) => received.push(payload));
    await longReceiver.ready();

    shortSender.notify("delim_probe", '{"a":1,"pipe":"x|y"}');
    await vi.waitFor(() => expect(received).toContain('{"a":1,"pipe":"x|y"}'), { timeout: 5000 });

    // Старая копия (до выкладки): 36-символьный UUID без разделителя `|`
    const legacyUuid = crypto.randomUUID();
    await testDb.current.pool.query("select pg_notify($1, $2)", ["delim_probe", `${legacyUuid}{"legacy":true}`]);
    await vi.waitFor(() => expect(received).toContain('{"legacy":true}'), { timeout: 5000 });

    // Промежуточный формат `${uuid}|${payload}` тоже читается без лишнего `|`
    const midUuid = crypto.randomUUID();
    await testDb.current.pool.query("select pg_notify($1, $2)", ["delim_probe", `${midUuid}|{"mid":true}`]);
    await vi.waitFor(() => expect(received).toContain('{"mid":true}'), { timeout: 5000 });
  });

  it("новый отправитель со стандартным 36-символьным UUID шлёт формат без `|`, совместимый со старым получателем (raw.slice(36))", async () => {
    const pg = await import("pg");
    const rawClient = new pg.default.Client({ connectionString: testDb.current.url });
    await rawClient.connect();
    cleanups.push(() => rawClient.end());
    const rawPayloads: string[] = [];
    rawClient.on("notification", (msg) => {
      if (msg.channel === "compat_probe" && msg.payload !== undefined) rawPayloads.push(msg.payload);
    });
    await rawClient.query('LISTEN "compat_probe"');

    const uuidSender = await notifier();
    const newReceiver = await notifier();
    const gotNew: string[] = [];
    newReceiver.listen("compat_probe", (payload) => gotNew.push(payload));
    await newReceiver.ready();

    const jsonPayload = JSON.stringify({ ok: true, pipe: "a|b" });
    uuidSender.notify("compat_probe", jsonPayload);

    await vi.waitFor(() => expect(rawPayloads).toHaveLength(1), { timeout: 5000 });
    const raw = rawPayloads[0]!;
    // Старый получатель (d8a94d1): режет ровно 36 символов UUID без `|`
    expect(raw.slice(0, 36)).toBe(uuidSender.instanceId);
    expect(raw.slice(36)).toBe(jsonPayload);
    expect(JSON.parse(raw.slice(36))).toEqual({ ok: true, pipe: "a|b" });

    // Новый получатель также получает точный payload (включая `|` в коротком payload)
    await vi.waitFor(() => expect(gotNew).toContain(jsonPayload), { timeout: 5000 });
    uuidSender.notify("compat_probe", "x|y");
    await vi.waitFor(() => expect(gotNew).toContain("x|y"), { timeout: 5000 });
  });

  it("обновление service-settings и key-sets на копии A мгновенно сбрасывает кэш на копии B через NOTIFY", async () => {
    const sigA = await notifier();
    const sigB = await notifier();
    const db = testDb.current.db;
    const cfg = testConfig({ imageProvider: "elevenlabs" });

    // Два разных объекта Db поверх одного пула, чтобы у копий A и B был независимый WeakMap-кэш service-settings.
    const { connectDatabase } = await import("@server/db/client");
    const connA = connectDatabase(testDb.current.url);
    const connB = connectDatabase(testDb.current.url);
    cleanups.push(() => connA.close(), () => connB.close());

    const stopA = bindServiceSettingsNotifier(connA.db, sigA);
    const stopB = bindServiceSettingsNotifier(connB.db, sigB);
    cleanups.push(async () => stopA(), async () => stopB());
    await Promise.all([sigA.ready(), sigB.ready()]);

    // Прогреваем кэш настроек на копии B
    const before = await loadServiceSettings(connB.db);
    cleanups.push(() => updateServiceSettings(connA.db, { priceMarkup: before.priceMarkup }));
    const nextMarkup = before.priceMarkup === 1.75 ? 1.85 : 1.75;
    await updateServiceSettings(connA.db, { priceMarkup: nextMarkup });

    // Копия B должна увидеть новое значение почти мгновенно (без ожидания 5 с TTL)
    await vi.waitFor(async () => {
      const fresh = await loadServiceSettings(connB.db);
      expect(fresh.priceMarkup).toBe(nextMarkup);
    }, { timeout: 2000 });

    // То же для реестра наборов ключей
    const regA = createKeySetRegistry({ config: cfg, db: connA.db, signals: sigA });
    const regB = createKeySetRegistry({ config: cfg, db: connB.db, signals: sigB });
    await Promise.all([sigA.ready(), sigB.ready()]);

    const row = await insertKeySet(db, { name: "Notify Set", enabled: true });
    expect((await regB.status(row.id))?.enabled).toBe(true);

    await db.update(keySets).set({ enabled: false, updatedAt: new Date(Date.now() + 2000) }).where(eq(keySets.id, row.id));
    regA.invalidate(row.id);

    await vi.waitFor(async () => {
      const st = await regB.status(row.id);
      expect(st?.enabled).toBe(false);
    }, { timeout: 2000 });
  });
});
