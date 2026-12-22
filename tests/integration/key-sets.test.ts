import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { generations, keySets, providerTasks, results, serviceSettings, users } from "@server/db/schema";
import { createGenerationJobs } from "@server/generation/jobs";
import { createKeySetRegistry, type KeySetRegistry } from "@server/key-sets/registry";
import { cipherOf, sealMcpToken } from "@server/key-sets/repo";
import { createFakeProvider } from "@server/providers/fake";
import {
  DEFAULT_LEGACY_USD_PER_1000_CREDITS,
  DEFAULT_PRICE_MARKUP,
  ensureServiceSettingsRow,
  updateServiceSettings,
} from "@server/service-settings";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody, priceTotal } from "../helpers/generations";
import { createTestKeySet } from "../helpers/key-sets";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Наборы ключей (ElevenLabs MCP): API админа, привязка клиента, отказ без набора, наценка клиента и ключи генерации в
// фоновом цикле — по набору самой генерации, даже если клиента перевели на другой набор.

const testDb = useTestDatabase();
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await testDb.current.db.update(generations).set({ status: "failed" }).where(inArray(generations.status, ["queued", "submitting", "running"]));
});

async function asAdmin(options: { imageProvider?: "fake" | "elevenlabs" } = {}) {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db, {
    config: testConfig({ imageProvider: options.imageProvider ?? "fake", publicBaseUrl: "https://studio.example.com" }),
  });
  const session = await loginAs(db, { role: "admin" });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...session.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { app, deps, db, session, send };
}

async function createConnectedMcpKeySet(db: typeof testDb.current.db, config: ReturnType<typeof testConfig>, name: string, token: string) {
  const id = await createTestKeySet(db, { name });
  const cipher = cipherOf(config);
  await db
    .update(keySets)
    .set({
      elevenlabsMcpProfileId: `prof_${id.slice(0, 8)}`,
      elevenlabsMcpUrl: `http://127.0.0.1:9/mcp/${id}`,
      elevenlabsMcpToken: sealMcpToken(cipher, id, token),
      elevenlabsMcpLastStatus: "connected",
      elevenlabsMcpConnectedAt: new Date(),
    })
    .where(eq(keySets.id, id));
  return id;
}

describe("API админа: наборы ключей", () => {
  it("создание: создаёт MCP-набор и возвращает его в списке", async () => {
    const { send } = await asAdmin();
    const response = await send("POST", "/api/admin/key-sets", { name: "Основной", note: "тест" });
    expect(response.status).toBe(201);
    const { keySet } = await response.json();
    expect(keySet).toMatchObject({
      name: "Основной",
      note: "тест",
      enabled: true,
      archived: false,
      elevenlabsMcpConnected: false,
      elevenlabsMcpMaxUsers: 2,
      keyUnreadable: false,
      users: 0,
    });
    const list = await (await send("GET", "/api/admin/key-sets")).json();
    expect(list.keySets.find((set: { id: string }) => set.id === keySet.id)).toMatchObject({ name: "Основной" });
  });

  it("пустое имя или неверный лимит пользователей — 422", async () => {
    const { send } = await asAdmin();
    expect((await send("POST", "/api/admin/key-sets", { name: "   " })).status).toBe(422);
    expect((await send("POST", "/api/admin/key-sets", { name: "Лишний лимит", elevenlabsMcpMaxUsers: 3 })).status).toBe(422);
  });

  it("правка: меняет имя, заметку, enabled и лимит; пустое тело — 422", async () => {
    const { send } = await asAdmin();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "Правка" })).json();
    const renamed = await send("PATCH", `/api/admin/key-sets/${keySet.id}`, { name: "Новое имя", enabled: false, elevenlabsMcpMaxUsers: 1 });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).keySet).toMatchObject({ name: "Новое имя", enabled: false, elevenlabsMcpMaxUsers: 1 });
    expect((await send("PATCH", `/api/admin/key-sets/${keySet.id}`, {})).status).toBe(422);
  });

  it("проверка набора без профиля Antidebot — ok: false с понятной проблемой", async () => {
    const { send } = await asAdmin();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "Проверка" })).json();
    const check = await (await send("POST", `/api/admin/key-sets/${keySet.id}/check`)).json();
    expect(check).toEqual({
      ok: false,
      problems: [{ provider: "elevenlabs", message: expect.stringContaining("профиль Antidebot") }],
    });
  });

  it("удаление: без работ — насовсем; с генерациями — в архив; с клиентами — 409", async () => {
    const { send, db } = await asAdmin();
    const create = async (name: string) => (await (await send("POST", "/api/admin/key-sets", { name })).json()).keySet.id as string;
    const unused = await create("Пустой набор");
    expect(await (await send("DELETE", `/api/admin/key-sets/${unused}`)).json()).toEqual({ deleted: true, archived: false });
    expect(await db.select().from(keySets).where(eq(keySets.id, unused))).toEqual([]);

    const bound = await create("С клиентом");
    const client = await loginAs(db, { keySetId: bound, balance: 1000 });
    expect((await send("DELETE", `/api/admin/key-sets/${bound}`)).status).toBe(409);

    // Клиент запустил генерацию, потом его перевели: набор с работой уходит в архив, а не удаляется.
    const { app } = createTestApp(db);
    expect((await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })))).status).toBe(201);
    await send("PATCH", `/api/admin/users/${client.user.id}`, { keySetId: null });
    expect(await (await send("DELETE", `/api/admin/key-sets/${bound}`)).json()).toEqual({ deleted: false, archived: true });
    const [row] = await db.select().from(keySets).where(eq(keySets.id, bound));
    expect(row).toMatchObject({ enabled: false, archivedAt: expect.any(Date) });
    expect((await send("PATCH", `/api/admin/users/${client.user.id}`, { keySetId: bound })).status).toBe(409);
  });

  it("не админу — 403 на всех адресах ключей и цен", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const session = await loginAs(db);
    const id = crypto.randomUUID();
    const requests: [string, string, unknown?][] = [
      ["GET", "/api/admin/key-sets"],
      ["POST", "/api/admin/key-sets", { name: "x" }],
      ["PATCH", `/api/admin/key-sets/${id}`, { name: "y" }],
      ["DELETE", `/api/admin/key-sets/${id}`],
      ["POST", `/api/admin/key-sets/${id}/check`],
      ["GET", "/api/admin/pricing"],
      ["PATCH", "/api/admin/pricing", { priceMarkup: 2 }],
      ["GET", "/api/admin/pricing/elevenlabs"],
      ["PUT", "/api/admin/pricing/elevenlabs", {}],
    ];
    for (const [method, path, body] of requests) {
      const response = await app.request(path, {
        method,
        headers: { ...session.headers, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
    }
  });
});

describe("API админа: цены", () => {
  it("общая наценка; правки таблицы ElevenLabs меняют итоговую таблицу и её версию", async () => {
    const { send } = await asAdmin();
    expect((await send("PATCH", "/api/admin/pricing", { priceMarkup: 1.5 })).status).toBe(422);
    expect(await (await send("GET", "/api/admin/pricing")).json()).toEqual({ priceMarkup: 1 });
    expect((await send("PATCH", "/api/admin/pricing", { priceMarkup: 0 })).status).toBe(422);

    const override = { credits: { low: { "1K": { "*": 60 } } }, perReferenceCredits: 80 };
    const put = await (await send("PUT", "/api/admin/pricing/elevenlabs", { images: { "gpt-image-2": override } })).json();
    expect(put.overrides).toEqual({ images: { "gpt-image-2": override } });
    expect(put.effective.images["gpt-image-2"]).toEqual(override);
    expect(put.effective.images["gemini-3-pro-image"]).toEqual(ELEVENLABS_PRICES.images["gemini-3-pro-image"]);
    expect(put.effective.version).not.toBe(ELEVENLABS_PRICES.version);
    const reset = await (await send("PUT", "/api/admin/pricing/elevenlabs", {})).json();
    expect(reset.effective.version).toBe(ELEVENLABS_PRICES.version);
    await send("PATCH", "/api/admin/pricing", { priceMarkup: 1 });
  });
});

describe("клиент и его набор", () => {
  it("админ привязывает набор без наценки", async () => {
    const { send, db } = await asAdmin();
    const setId = await createTestKeySet(db, { name: "Для привязки" });
    const client = await loginAs(db, { keySetId: null });
    const response = await send("PATCH", `/api/admin/users/${client.user.id}`, { keySetId: setId, priceMarkup: null });
    expect(response.status).toBe(200);
    expect((await response.json()).user).toMatchObject({ keySetId: setId, priceMarkup: null });
    expect((await send("PATCH", `/api/admin/users/${client.user.id}`, { keySetId: crypto.randomUUID() })).status).toBe(404);
  });

  it("без набора: в студии понятная причина и ни одной модели, запуск — 403 no_key_set без списания", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db, { config: testConfig({ imageProvider: "elevenlabs" }) });
    const client = await loginAs(db, { keySetId: null, balance: 1000 });
    const boot = await (await app.request("/api/bootstrap", { headers: client.headers })).json();
    expect(boot.generationBlocked).toMatchObject({ code: "no_key_set", message: expect.stringContaining("набор ключей") });
    expect(boot.catalog.models).toEqual([]);
    const launch = await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })));
    expect(launch.status).toBe(403);
    expect(await launch.json()).toMatchObject({ error: "no_key_set" });
    const [row] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, client.user.id));
    expect(row!.balance).toBe(1000);
  });

  it("набор выключен: запуск — 403 key_set_disabled, в студии — причина", async () => {
    const db = testDb.current.db;
    const setId = await createTestKeySet(db, { name: "Выключенный", enabled: false });
    const { app } = createTestApp(db);
    const client = await loginAs(db, { keySetId: setId, balance: 1000 });
    const boot = await (await app.request("/api/bootstrap", { headers: client.headers })).json();
    expect(boot.generationBlocked).toMatchObject({ code: "key_set_disabled" });
    const launch = await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })));
    expect(launch.status).toBe(403);
    expect(await launch.json()).toMatchObject({ error: "key_set_disabled" });
  });

  it("курс валюты меняет отображение, оставляя баланс и стоимость запуска в кредитах студии", async () => {
    const { send, db, app } = await asAdmin();
    const client = await loginAs(db, { balance: 600_000 });
    const path = `/api/admin/users/${client.user.id}`;
    expect((await send("PATCH", path, { creditScale: 0 })).status).toBe(422);
    expect((await send("PATCH", path, { creditScale: 10 })).status).toBe(200);
    const boot = await (await app.request("/api/bootstrap", { headers: client.headers })).json();
    expect(boot).toMatchObject({ balance: 600_000, catalog: { creditScale: 1, markup: 1 } });
    expect((await send("PATCH", path, { creditCurrency: "RUB", creditScale: 0.002 })).status).toBe(200);
    const rub = await (await app.request("/api/bootstrap", { headers: client.headers })).json();
    expect(rub).toMatchObject({ balance: 600_000, catalog: { creditCurrency: "RUB", creditScale: 0.002 } });
    const body = launchBody({ count: 1 });
    const response = await app.request("/api/generations", jsonRequest(client.headers, body));
    expect(response.status).toBe(201);
    const [row] = await db.select().from(users).where(eq(users.id, client.user.id));
    expect(row!.balance).toBe(600_000 - priceTotal(body));
  });

  it("старая персональная наценка не влияет на запуск, устаревшая цена отклоняется", async () => {
    const db = testDb.current.db;
    const { app } = createTestApp(db);
    const client = await loginAs(db, { priceMarkup: 2, balance: 10_000 });
    const body = launchBody({ count: 1 });
    const stale = await app.request("/api/generations", jsonRequest(client.headers, { ...body, expectedPrice: 1 }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "price_changed", price: priceTotal(body, 2) });
    const response = await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 }, 2)));
    expect(response.status).toBe(201);
    const { generation } = await response.json();
    const [row] = await db.select().from(generations).where(eq(generations.id, generation.id));
    expect(row).toMatchObject({ priceMarkup: 1, keySetId: client.user.keySetId, priceTotal: priceTotal(body, 2) });
  });
});

/** Запуск по цене каталога набора: первый ответ 409 называет цену, второй запуск — с ней. */
async function launchAtCatalogPrice(app: ReturnType<typeof createTestApp>["app"], headers: Record<string, string>) {
  const body = launchBody({ count: 1, expectedPrice: 0 });
  const quote = await app.request("/api/generations", jsonRequest(headers, body));
  expect(quote.status).toBe(409);
  const { price } = await quote.json();
  return app.request("/api/generations", jsonRequest(headers, { ...body, expectedPrice: price }));
}

describe("фоновый цикл: ключи — по набору генерации", () => {
  async function realModeSetup() {
    const db = testDb.current.db;
    const clock = createManualClock(new Date());
    const timers = createManualTimers(clock);
    const config = testConfig({ imageProvider: "elevenlabs", generationTimeoutMs: 60_000 });
    const setA = await createConnectedMcpKeySet(db, config, "Набор А", "gw_token_aaaa_0000");
    const setB = await createConnectedMcpKeySet(db, config, "Набор Б", "gw_token_bbbb_0000");
    const fakeA = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    const fakeB = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
    const real = createKeySetRegistry({ config, db });
    const byId = new Map([
      [setA, fakeA],
      [setB, fakeB],
    ]);
    // Настоящий реестр (что набор открывает, включён ли), а вместо адаптеров ElevenLabs MCP — подделка на каждый набор.
    const keySetsRegistry: KeySetRegistry = { ...real, adapter: (name, id) => (name === "elevenlabs" && id ? byId.get(id) : undefined), adapters: () => [fakeA, fakeB] };
    const { app, deps } = createTestApp(db, { clock, config, keySets: keySetsRegistry });
    const jobs = createGenerationJobs({ ...deps, timers });
    stops.push(() => jobs.stop());
    const settle = async () => {
      jobs.kick();
      await jobs.idle();
      for (let i = 0; i < 5 && timers.pending().length > 0; i++) {
        timers.fireNext();
        await jobs.idle();
      }
    };
    return { db, app, deps, jobs, setA, setB, fakeA, fakeB, settle, timers, clock, launch: (headers: Record<string, string>, on = app) => launchAtCatalogPrice(on, headers) };
  }

  it("клиента перевели на другой набор посреди генерации — результат забирает прежний набор", async () => {
    const t = await realModeSetup();
    const client = await loginAs(t.db, { keySetId: t.setA, balance: 10_000 });
    const response = await t.launch(client.headers);
    expect(response.status).toBe(201);
    const { generation } = await response.json();
    t.jobs.kick();
    await t.jobs.idle();
    expect(t.fakeA.submitted).toHaveLength(1);
    const [task] = await t.db.select().from(providerTasks).where(eq(providerTasks.generationId, generation.id));
    expect(task!.keySetId).toBe(t.setA);

    await t.db.update(users).set({ keySetId: t.setB }).where(eq(users.id, client.user.id));
    await t.settle();
    expect(t.fakeB.submitted).toHaveLength(0);
    const [result] = await t.db.select().from(results).where(eq(results.generationId, generation.id));
    expect(result!.status).toBe("ready");
  });

  it("набор выключили посреди генерации — начатое доводится, новый запуск отклонён", async () => {
    const t = await realModeSetup();
    const client = await loginAs(t.db, { keySetId: t.setA, balance: 10_000 });
    const { generation } = await (await t.launch(client.headers)).json();
    t.jobs.kick();
    await t.jobs.idle();
    await t.db.update(keySets).set({ enabled: false }).where(eq(keySets.id, t.setA));
    t.deps.keySets!.invalidate(t.setA);
    await t.settle();
    const [result] = await t.db.select().from(results).where(eq(results.generationId, generation.id));
    expect(result!.status).toBe("ready");
    const again = await t.app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })));
    expect(again.status).toBe(403);
    expect(await again.json()).toMatchObject({ error: "key_set_disabled" });
  });
});

describe("доработки по ревью 3б", () => {
  it("битый набор (токен MCP не расшифровывается): клиенту — «набор недоступен», админке — пометка, а не 500; соседние наборы работают", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs", publicBaseUrl: "https://studio.example.com" });
    const [broken] = await db
      .insert(keySets)
      .values({
        id: crypto.randomUUID(),
        name: "Битый",
        elevenlabsMode: "mcp",
        elevenlabsMcpUrl: "http://127.0.0.1:9/mcp/broken",
        elevenlabsMcpToken: "v1.AAAAAAAAAAAAAAAA.AAAA.AAAAAAAAAAAAAAAAAAAAAA",
      })
      .returning();
    const goodId = await createConnectedMcpKeySet(db, config, "Целый", "gw_token_good_0000");
    const { send, deps, app } = await asAdmin({ imageProvider: "elevenlabs" });
    const client = await loginAs(db, { keySetId: broken!.id, balance: 1000 });

    const list = await send("GET", "/api/admin/key-sets");
    expect(list.status).toBe(200);
    const shown = (await list.json()).keySets.find((set: { id: string }) => set.id === broken!.id);
    expect(shown).toMatchObject({ keyUnreadable: true, elevenlabsMcpConnected: false });

    const { keySetsOf } = await import("@server/key-sets/registry");
    await expect(keySetsOf(deps).load([broken!.id, goodId])).resolves.toBeUndefined();
    expect(keySetsOf(deps).adapter("elevenlabs", goodId)).toBeDefined();

    const boot = await (await app.request("/api/bootstrap", { headers: client.headers })).json();
    expect(boot.generationBlocked).toMatchObject({ code: "key_set_unavailable", message: expect.stringContaining("недоступен") });
    const launch = await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })));
    expect(launch.status).toBe(403);
    expect(await launch.json()).toMatchObject({ error: "key_set_unavailable" });
  });

  it("цены ElevenLabs — строго больше нуля; изменение множителя запрещено", async () => {
    const { send, db } = await asAdmin();
    const zero = { credits: { low: { "1K": { "*": 0 } } }, perReferenceCredits: 75 };
    expect((await send("PUT", "/api/admin/pricing/elevenlabs", { images: { "gpt-image-2": zero } })).status).toBe(422);
    const zeroVideo = { resolution: "720p", sound: null, creditsPerSecond: 0 };
    expect((await send("PUT", "/api/admin/pricing/elevenlabs", { videos: { "veo-3": [zeroVideo] } })).status).toBe(422);

    const cheap = await send("PATCH", "/api/admin/pricing", { priceMarkup: 0.5 });
    expect(cheap.status).toBe(422);
    expect(await (await send("PATCH", "/api/admin/pricing", { priceMarkup: 1 })).json()).toEqual({ priceMarkup: 1 });

    const client = await loginAs(db);
    expect((await send("PATCH", `/api/admin/users/${client.user.id}`, { priceMarkup: 0.8 })).status).toBe(422);
  });

  it("запуск перепроверяет набор в транзакции: набор выключили или убрали в архив в обход кэша — 403", async () => {
    const db = testDb.current.db;
    const setId = await createTestKeySet(db, { name: "Выключат на лету" });
    const { app } = createTestApp(db);
    const client = await loginAs(db, { keySetId: setId, balance: 10_000 });
    expect((await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })))).status).toBe(201);
    // Кэш реестра ещё помнит набор включённым — решает строка набора под блокировкой запуска.
    await db.update(keySets).set({ enabled: false }).where(eq(keySets.id, setId));
    const off = await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })));
    expect(off.status).toBe(403);
    expect(await off.json()).toMatchObject({ error: "key_set_disabled" });
    await db.update(keySets).set({ enabled: true, archivedAt: new Date() }).where(eq(keySets.id, setId));
    expect((await app.request("/api/generations", jsonRequest(client.headers, launchBody({ count: 1 })))).status).toBe(403);
  });

  it("удаление набора в гонке с привязкой клиента: 409, а не 500", async () => {
    const { send, db } = await asAdmin();
    const setId = await createTestKeySet(db, { name: "Гонка удаления" });
    const client = await loginAs(db, { keySetId: null });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // Параллельная транзакция привязывает клиента и держит строку набора, пока удаление не встанет в ожидание.
    const binding = db.transaction(async (tx) => {
      await tx.update(users).set({ keySetId: setId }).where(eq(users.id, client.user.id));
      await gate;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const deleting = send("DELETE", `/api/admin/key-sets/${setId}`);
    const { sql } = await import("drizzle-orm");
    for (let waited = 0; waited < 200; waited++) {
      const { rows } = await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      if ((rows[0] as { n: number }).n > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    await binding;
    const response = await deleting;
    expect(response.status).toBe(409);
    expect(await db.select().from(keySets).where(eq(keySets.id, setId))).toHaveLength(1);
  });

  it("Audit10 F10: ensureServiceSettingsRow идемпотентно создаёт строку global и не перетирает существующие настройки", async () => {
    const db = testDb.current.db;
    await db.delete(serviceSettings);
    expect(await db.select().from(serviceSettings)).toEqual([]);

    await ensureServiceSettingsRow(db);
    const [created] = await db.select().from(serviceSettings).where(eq(serviceSettings.id, "global"));
    expect(created).toMatchObject({
      id: "global",
      usdPer1000Credits: DEFAULT_LEGACY_USD_PER_1000_CREDITS,
      priceMarkup: DEFAULT_PRICE_MARKUP,
    });

    await updateServiceSettings(db, { priceMarkup: 1.5 });
    await ensureServiceSettingsRow(db);
    const [kept] = await db.select().from(serviceSettings).where(eq(serviceSettings.id, "global"));
    expect(kept!.priceMarkup).toBe(1.5);
  });
});
