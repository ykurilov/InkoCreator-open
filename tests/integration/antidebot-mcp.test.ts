import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpKeepalive, PENDING_STALE_MS, runMcpKeepalivePass } from "@server/antidebot/keepalive";
import { DEFAULT_ELEVENLABS_MCP_CLIENT_ID } from "@server/config";
import { createKeySetRegistry } from "@server/key-sets/registry";
import { creditOperations, generations, keySets, providerMedia, references, users } from "@server/db/schema";
import { newId, newProviderTaskId } from "@server/db/ids";
import { createTestApp, testConfig } from "../helpers/app";
import { startFakeAntidebotServer } from "../helpers/fake-antidebot";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function setupWithFakeAntidebot(
  options: {
    clockStart?: Date;
    vncUrl?: string;
    publicBaseUrl?: string;
    oauthClientId?: string;
    fakeOptions?: Parameters<typeof startFakeAntidebotServer>[0];
  } = {},
) {
  const db = testDb.current.db;
  const clock = createManualClock(options.clockStart ?? new Date("2026-11-15T12:00:00Z"));
  const fake = await startFakeAntidebotServer(options.fakeOptions);
  cleanups.push(() => fake.close());

  const config = testConfig({
    imageProvider: "fake",
    ...(options.publicBaseUrl !== undefined ? { publicBaseUrl: options.publicBaseUrl } : {}),
    antidebot: {
      baseUrl: fake.baseUrl,
      apiToken: fake.masterToken,
      ...(options.vncUrl ? { vncUrl: options.vncUrl } : {}),
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      oauthClientId: options.oauthClientId ?? DEFAULT_ELEVENLABS_MCP_CLIENT_ID,
    },
  });
  const { app, deps } = createTestApp(db, { config, clock });
  const admin = await loginAs(db, { role: "admin" });
  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...admin.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  return { db, clock, fake, config, app, deps, admin, send };
}

describe("Antidebot MCP: полный админский поток", () => {
  it("создание MCP-набора → профиль с автоподбором socks5→http → браузер → connect → status (токен + автостоп) → check → восстановление → disconnect → удаление", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot({ vncUrl: "http://127.0.0.1:3541" });

    // Автоподбор протокола: socks5 отклоняется, http принимается
    fake.setCheckProxyHandler((profile) => {
      if (profile.proxy.startsWith("socks5://")) {
        return { status: "error", error: "socks5 handshake failed" };
      }
      return { status: "ok", exit_ip: "203.0.113.77", country: "DE" };
    });

    // 1. GET /api/admin/key-sets возвращает статус antidebot
    const initialList = await (await send("GET", "/api/admin/key-sets")).json();
    expect(initialList.antidebot).toEqual({ configured: true, vncAvailable: true });

    // 2. Создание MCP-набора без ключей
    const createRes = await send("POST", "/api/admin/key-sets", {
      name: "MCP Студия",
      elevenlabsMode: "mcp",
    });
    expect(createRes.status).toBe(201);
    const { keySet: created } = await createRes.json();
    expect(created).toMatchObject({
      name: "MCP Студия",
      elevenlabsMcpProfileId: null,
      elevenlabsMcpConnected: false,
      elevenlabsMcpMaxUsers: 2,
      boundUsers: [],
    });

    // 3. Создание профиля с ip:port:user:pass (auto: socks5 падает → пересоздаёт с http)
    const profRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/profile`, {
      proxy: "203.0.113.77:8080:ispuser:isppass99",
      protocol: "auto",
    });
    expect(profRes.status).toBe(200);
    const profBody = await profRes.json();
    expect(profBody).toMatchObject({
      proxyStatus: "ok",
      exitIp: "203.0.113.77",
      country: "DE",
    });
    const profileId = profBody.keySet.elevenlabsMcpProfileId as string;
    expect(profileId).toBeTruthy();
    // Неудачный socks5 профиль удалён, живой профиль ровно один и на http://
    expect(fake.profiles.size).toBe(1);
    expect(fake.profiles.get(profileId)?.proxy).toBe("http://ispuser:isppass99@203.0.113.77:8080");
    // Пароль прокси нигде не утек в ответ или БД
    expect(JSON.stringify(profBody)).not.toContain("isppass99");
    const [rowAfterProfile] = await db.select().from(keySets).where(eq(keySets.id, created.id));
    expect(JSON.stringify(rowAfterProfile)).not.toContain("isppass99");

    // 4. Старт браузера
    const expectedVncPath = "/api/admin/antidebot/vnc/embed.html";
    const startRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/browser/start`, {});
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({ running: true, vncPath: expectedVncPath });
    expect(fake.profiles.get(profileId)?.running).toBe(true);
    expect(fake.profiles.get(profileId)?.openedUrls).toContain("https://elevenlabs.io/app/sign-up");

    // Повторный старт без forceOpenUrl, когда браузер уже запущен — НЕ вызывает open-url и не плодит дублирующие вкладки
    const openedCountBefore = fake.profiles.get(profileId)?.openedUrls.length ?? 0;
    const reopenWithoutForce = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/browser/start`, {
      openUrl: "https://elevenlabs.io/app/sign-up",
    });
    expect(reopenWithoutForce.status).toBe(200);
    expect(await reopenWithoutForce.json()).toMatchObject({ running: true, vncPath: expectedVncPath });
    expect(fake.profiles.get(profileId)?.openedUrls).toHaveLength(openedCountBefore);

    // Явный forceOpenUrl: true на запущенном профиле — вызывает open-url
    const openAnother = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/browser/start`, {
      openUrl: "https://elevenlabs.io/app/settings",
      forceOpenUrl: true,
    });
    expect(openAnother.status).toBe(200);
    expect(fake.profiles.get(profileId)?.openedUrls).toContain("https://elevenlabs.io/app/settings");

    // 5. Запуск OAuth MCP подключения
    const connectRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/mcp/connect`, {});
    expect(connectRes.status).toBe(200);
    const connectBody = await connectRes.json();
    expect(connectBody).toMatchObject({
      status: "pending",
      openedInBrowser: true,
      vncPath: expectedVncPath,
      keySet: { elevenlabsMcpLastStatus: "pending" },
    });

    // 6. Админ подтверждает OAuth в браузере (имитируем переход в connected в фейке)
    const fakeProfile = fake.profiles.get(profileId)!;
    fakeProfile.mcpStatus = "connected";
    fakeProfile.hasRefreshToken = true;
    fakeProfile.accessTokenExpiresAt = new Date(Date.now() + 3600_000).toISOString();

    // GET /mcp/status строго читающий: НЕ ротирует токен и НЕ останавливает браузер, пока не вызван POST /mcp/finalize!
    const statusBeforeFinalize = await send("GET", `/api/admin/key-sets/${created.id}/antidebot/mcp/status`);
    expect(statusBeforeFinalize.status).toBe(200);
    expect(await statusBeforeFinalize.json()).toMatchObject({
      status: "connected",
      connectedInApp: false,
      browserStopped: false,
    });
    expect(fakeProfile.running).toBe(true);
    expect(fakeProfile.gatewayToken).toBeNull();

    // POST /mcp/finalize выпускает gateway_token, шифрует его в БД и останавливает браузер!
    const finalizeRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/mcp/finalize`, {});
    expect(finalizeRes.status).toBe(200);
    const statusBody = await finalizeRes.json();
    expect(statusBody).toMatchObject({
      status: "connected",
      connectedInApp: true,
      browserStopped: true,
      keySet: {
        elevenlabsMcpConnected: true,
        elevenlabsMcpLastStatus: "connected",
        elevenlabsMcpLastError: null,
      },
    });
    expect(fakeProfile.running).toBe(false);
    expect(fakeProfile.gatewayToken).toMatch(/^adb_mcp_/);
    // В ответе нет открытого токена, а в БД он зашифрован
    expect(JSON.stringify(statusBody)).not.toContain(fakeProfile.gatewayToken!);
    const [rowConnected] = await db.select().from(keySets).where(eq(keySets.id, created.id));
    expect(rowConnected!.elevenlabsMcpToken).toMatch(/^v1\./);
    expect(rowConnected!.elevenlabsMcpToken).not.toContain(fakeProfile.gatewayToken!);
    expect(rowConnected!.elevenlabsMcpUrl).toBe(`${fake.baseUrl}/api/profiles/${profileId}/mcp`);

    // 7. POST /api/admin/key-sets/:id/check — всё хорошо
    const checkOk = await send("POST", `/api/admin/key-sets/${created.id}/check`, {});
    expect(checkOk.status).toBe(200);
    expect(await checkOk.json()).toEqual({ ok: true, problems: [] });

    // 8. Разрыв подключения → check советует «Восстановить подключение» → повторный connect + status + finalize
    fakeProfile.mcpStatus = "error";
    fakeProfile.lastError = "oauth refresh token revoked";
    const checkBroken = await send("POST", `/api/admin/key-sets/${created.id}/check`, {});
    expect(checkBroken.status).toBe(200);
    const brokenBody = await checkBroken.json();
    expect(brokenBody.ok).toBe(false);
    expect(brokenBody.problems[0]?.message).toContain("Восстановить подключение");

    // Восстановление: mcp/connect сам поднимает остановленный браузер!
    const reconnectRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/mcp/connect`, {});
    expect(reconnectRes.status).toBe(200);
    expect(fakeProfile.running).toBe(true);

    const oldToken = fakeProfile.gatewayToken;
    // Пока OAuth ещё в pending (старый токен лежит в БД), GET /mcp/status обязан отдавать connectedInApp: false!
    const pendingStatusRes = await send("GET", `/api/admin/key-sets/${created.id}/antidebot/mcp/status`);
    expect(pendingStatusRes.status).toBe(200);
    expect(await pendingStatusRes.json()).toMatchObject({ status: "pending", connectedInApp: false });

    fakeProfile.mcpStatus = "connected";
    fakeProfile.lastError = null;
    // Даже когда Antidebot уже connected, но БД ещё pending — GET /mcp/status отдаёт connectedInApp: false до finalize
    const waitingFinalize = await send("GET", `/api/admin/key-sets/${created.id}/antidebot/mcp/status`);
    expect(await waitingFinalize.json()).toMatchObject({ status: "connected", connectedInApp: false });

    const reconnectedStatus = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/mcp/finalize`, {});
    expect(reconnectedStatus.status).toBe(200);
    const reconnectedBody = await reconnectedStatus.json();
    expect(reconnectedBody).toMatchObject({ status: "connected", connectedInApp: true, browserStopped: true });
    expect(fakeProfile.gatewayToken).not.toBe(oldToken);
    expect(fakeProfile.running).toBe(false);

    // 9. Disconnect очищает токен в БД и отключает в Antidebot
    const discRes = await send("POST", `/api/admin/key-sets/${created.id}/antidebot/mcp/disconnect`, {});
    expect(discRes.status).toBe(200);
    expect(await discRes.json()).toMatchObject({
      disconnected: true,
      keySet: { elevenlabsMcpConnected: false, elevenlabsMcpLastStatus: "disconnected" },
    });
    expect(fakeProfile.mcpStatus).toBe("disconnected");

    // 10. Удаление набора удаляет и профиль в Antidebot
    const delRes = await send("DELETE", `/api/admin/key-sets/${created.id}`);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, archived: false });
    expect(fake.profiles.has(profileId)).toBe(false);
  });
});

describe("Antidebot MCP: лимит 2 пользователей и конкурентная гонка", () => {
  it("ограничивает число пользователей на MCP-наборе (включая параллельную привязку 2-го и 3-го)", async () => {
    const { db, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP на двоих", elevenlabsMode: "mcp" })).json();

    // 1-й пользователь создаётся с этим набором — OK
    const u1Res = await send("POST", "/api/admin/users", {
      email: "mcp-u1@test.local",
      password: "password-1234",
      keySetId: keySet.id,
    });
    expect(u1Res.status).toBe(201);
    const u1 = (await u1Res.json()).user;

    // Обновить самого u1 с тем же keySetId — не должно считаться 2-м местом
    const selfPatch = await send("PATCH", `/api/admin/users/${u1.id}`, { name: "Первый", keySetId: keySet.id });
    expect(selfPatch.status).toBe(200);

    // Заведём u2 и u3 без набора и одновременно привяжем обоих к набору с лимитом 2 (уже занято 1 место!)
    const u2 = (await loginAs(db, { keySetId: null })).user;
    const u3 = (await loginAs(db, { keySetId: null })).user;

    const [r2, r3] = await Promise.all([
      send("PATCH", `/api/admin/users/${u2.id}`, { keySetId: keySet.id }),
      send("PATCH", `/api/admin/users/${u3.id}`, { keySetId: keySet.id }),
    ]);
    const statuses = [r2.status, r3.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Проверим в БД, что привязано ровно 2 пользователя
    const boundRows = await db.select({ id: users.id }).from(users).where(eq(users.keySetId, keySet.id));
    expect(boundRows).toHaveLength(2);

    // Попытка создать ещё одного пользователя прямо с этим набором — 409
    const u4Res = await send("POST", "/api/admin/users", {
      email: "mcp-u4@test.local",
      password: "password-1234",
      keySetId: keySet.id,
    });
    expect(u4Res.status).toBe(409);

    // Уменьшить лимит до 1, пока привязано 2 — 409
    const shrinkRes = await send("PATCH", `/api/admin/key-sets/${keySet.id}`, { elevenlabsMcpMaxUsers: 1 });
    expect(shrinkRes.status).toBe(409);
  });
});

describe("Antidebot MCP: деление лимита поровну и учёт трат boundUsers", () => {
  it("split-credits делит сумму 50/50 с expiresAt, идемпотентен по clientId и отказывает при 1 пользователе; boundUsers считает spentTotal и spentLast30Days", async () => {
    const { db, clock, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Сплит", elevenlabsMode: "mcp" })).json();

    const accessUntil1 = new Date("2026-12-31T23:59:59Z");
    const u1 = (await loginAs(db, { email: "split1@test.local", name: "Анна", keySetId: keySet.id, accessUntil: accessUntil1 })).user;

    // При 1 пользователе — 409
    const singleRes = await send("POST", `/api/admin/key-sets/${keySet.id}/split-credits`, {
      totalCredits: 100,
      clientId: "split-op-single",
    });
    expect(singleRes.status).toBe(409);

    const u2 = (await loginAs(db, { email: "split2@test.local", name: "Борис", keySetId: keySet.id })).user;

    // Делим нечётную сумму 101 на двоих с одинаковым expiresAt
    const expiresAt = new Date("2026-12-15T12:00:00Z").toISOString();
    const splitRes = await send("POST", `/api/admin/key-sets/${keySet.id}/split-credits`, {
      totalCredits: 101,
      expiresAt,
      reason: "Месячный лимит пополам",
      clientId: "split-op-nov-2026",
    });
    expect(splitRes.status).toBe(200);
    const splitBody = await splitRes.json();
    expect(splitBody.grants).toHaveLength(2);
    expect(splitBody.grants.map((g: { amount: number }) => g.amount)).toEqual([50, 51]);
    expect(splitBody.grants.every((g: { repeated?: boolean }) => !g.repeated)).toBe(true);

    // Повтор с тем же clientId — идемпотентно, баланс не удваивается!
    const repeatRes = await send("POST", `/api/admin/key-sets/${keySet.id}/split-credits`, {
      totalCredits: 101,
      expiresAt,
      reason: "Месячный лимит пополам",
      clientId: "split-op-nov-2026",
    });
    expect(repeatRes.status).toBe(200);
    const repeatBody = await repeatRes.json();
    expect(repeatBody.grants.every((g: { repeated?: boolean }) => g.repeated === true)).toBe(true);

    // Добавим исторические траты и возвраты для u1:
    // 1) 45 дней назад: charge -40, refund +10 (чистыми 30 — входит в spentTotal, НЕ входит в spentLast30Days)
    // 2) 5 дней назад: charge -25, refund +5 (чистыми 20 — входит и в spentTotal, и в spentLast30Days)
    const genOldId = newId();
    const genNewId = newId();
    const oldDate = new Date(clock.now().getTime() - 45 * 24 * 60 * 60_000);
    const newDate = new Date(clock.now().getTime() - 5 * 24 * 60 * 60_000);
    await db.insert(generations).values([
      {
        id: genOldId,
        providerTaskId: newProviderTaskId(),
        provider: "runware",
        keySetId: keySet.id,
        userId: u1.id,
        clientId: randomUUID(),
        prompt: "old gen",
        modelId: "flux",
        kind: "image",
        params: { resolution: "1K", aspect: "1:1" },
        count: 1,
        pricePerImage: 40,
        priceTotal: 40,
        priceVersion: "v1",
        status: "completed",
        deadlineAt: oldDate,
        createdAt: oldDate,
      },
      {
        id: genNewId,
        providerTaskId: newProviderTaskId(),
        provider: "runware",
        keySetId: keySet.id,
        userId: u1.id,
        clientId: randomUUID(),
        prompt: "new gen",
        modelId: "flux",
        kind: "image",
        params: { resolution: "1K", aspect: "1:1" },
        count: 1,
        pricePerImage: 25,
        priceTotal: 25,
        priceVersion: "v1",
        status: "completed",
        deadlineAt: newDate,
        createdAt: newDate,
      },
    ]);
    await db.insert(creditOperations).values([
      { id: newId(), userId: u1.id, kind: "charge", amount: -40, balanceAfter: 10, generationId: genOldId, createdAt: oldDate },
      { id: newId(), userId: u1.id, kind: "refund", amount: 10, balanceAfter: 20, generationId: genOldId, variantIndex: 0, reason: "partial", createdAt: oldDate },
      { id: newId(), userId: u1.id, kind: "charge", amount: -25, balanceAfter: 25, generationId: genNewId, createdAt: newDate },
      { id: newId(), userId: u1.id, kind: "refund", amount: 5, balanceAfter: 30, generationId: genNewId, variantIndex: 0, reason: "partial", createdAt: newDate },
    ]);

    const listRes = await send("GET", "/api/admin/key-sets");
    const listBody = await listRes.json();
    const ks = listBody.keySets.find((item: { id: string }) => item.id === keySet.id);
    expect(ks.users).toBe(2);
    expect(ks.boundUsers).toHaveLength(2);
    const bu1 = ks.boundUsers.find((u: { id: string }) => u.id === u1.id);
    const bu2 = ks.boundUsers.find((u: { id: string }) => u.id === u2.id);
    expect(bu1).toMatchObject({
      email: "split1@test.local",
      name: "Анна",
      access: "active",
      accessUntil: accessUntil1.toISOString(),
      spentTotal: 50,
      spentLast30Days: 20,
    });
    expect(bu1.balance + bu2.balance).toBe(101);
    expect(bu1.expiringBalance + bu2.expiringBalance).toBe(101);
    expect(bu1.expiringSettleAt).toBe(expiresAt);
    expect(bu2.expiringSettleAt).toBe(expiresAt);
    expect(bu2.spentTotal).toBe(0);
    expect(bu2.spentLast30Days).toBe(0);
  });
});

describe("Antidebot MCP: фоновый keepalive", () => {
  it("вызывает ping при приближении срока токена (< 20 мин), не дёргает свежие и сохраняет карантин/ошибку", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    // Вспомогательная настройка подключённого MCP-набора
    async function createConnectedMcp(name: string) {
      const { keySet } = await (await send("POST", "/api/admin/key-sets", { name, elevenlabsMode: "mcp" })).json();
      const { keySet: withProf } = await (
        await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.88:8080:u:p", protocol: "http" })
      ).json();
      const profileId = withProf.elevenlabsMcpProfileId as string;
      const fp = fake.profiles.get(profileId)!;
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      fp.mcpStatus = "connected";
      fp.hasRefreshToken = true;
      fp.accessTokenExpiresAt = new Date(clock.now().getTime() + 60 * 60_000).toISOString();
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
      return { keySetId: keySet.id as string, profileId, fakeProfile: fp };
    }

    const soonExpiring = await createConnectedMcp("Скоро истечёт");
    const fresh = await createConnectedMcp("Свежий");
    const quarantined = await createConnectedMcp("В карантине");

    // 1) У первого токен истекает через 10 минут (< 20 мин) → keepalive должен отправить ping
    soonExpiring.fakeProfile.accessTokenExpiresAt = new Date(clock.now().getTime() + 10 * 60_000).toISOString();
    // 2) У второго токен истекает через 50 минут → ping не нужен
    fresh.fakeProfile.accessTokenExpiresAt = new Date(clock.now().getTime() + 50 * 60_000).toISOString();
    // 3) У третьего статус quarantined с ошибкой
    quarantined.fakeProfile.mcpStatus = "quarantined";
    quarantined.fakeProfile.proxyStatus = "quarantined";
    quarantined.fakeProfile.lastError = "proxy blocked by target";

    fake.requests.length = 0;

    await runMcpKeepalivePass(deps);

    const pings = fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/mcp"));
    expect(pings).toHaveLength(1);
    expect(pings[0]!.path).toBe(`/api/profiles/${soonExpiring.profileId}/mcp`);
    expect(pings[0]!.authorization).toBe(`Bearer ${soonExpiring.fakeProfile.gatewayToken}`);
    expect(pings[0]!.body).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(JSON.stringify(pings[0]!.body)).not.toContain("keepalive");

    // Статусы в БД обновились
    const [rowSoon] = await db.select().from(keySets).where(eq(keySets.id, soonExpiring.keySetId));
    const [rowFresh] = await db.select().from(keySets).where(eq(keySets.id, fresh.keySetId));
    const [rowQuar] = await db.select().from(keySets).where(eq(keySets.id, quarantined.keySetId));

    expect(rowSoon!.elevenlabsMcpLastStatus).toBe("connected");
    expect(rowSoon!.elevenlabsMcpCheckedAt?.toISOString()).toBe(clock.now().toISOString());
    expect(rowFresh!.elevenlabsMcpLastStatus).toBe("connected");
    expect(rowQuar!.elevenlabsMcpLastStatus).toBe("quarantined");
    expect(rowQuar!.elevenlabsMcpLastError).toContain("proxy blocked by target");
  });

  it("условный UPDATE keepalive не затирает свежее отключение набора, а stop() мгновенно прерывает зависший запрос по AbortSignal", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Race", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.88:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    const fp = fake.profiles.get(profileId)!;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fp.mcpStatus = "connected";
    fp.hasRefreshToken = true;
    fp.accessTokenExpiresAt = new Date(clock.now().getTime() + 60 * 60_000).toISOString();
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    // 1. Медленный keepalive: пока летит fetch, админ отключает MCP — ответ keepalive не должен затереть disconnected!
    let releaseSlowFetch!: () => void;
    let fetchStarted!: () => void;
    let slowedOnce = false;
    const fetchStartedPromise = new Promise<void>((r) => {
      fetchStarted = r;
    });
    const slowFetch: typeof fetch = async (input) => {
      const urlStr = String(input);
      if (!slowedOnce && urlStr.startsWith(fake.baseUrl) && urlStr.includes(profileId)) {
        slowedOnce = true;
        fetchStarted();
        await new Promise<void>((r) => {
          releaseSlowFetch = r;
        });
      }
      return new Response(
        JSON.stringify({
          profile_id: profileId,
          status: "connected",
          access_token_expires_at: new Date(clock.now().getTime() + 60 * 60_000).toISOString(),
          proxy_exit_ip: "203.0.113.88",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const passPromise = runMcpKeepalivePass(deps, { fetch: slowFetch });
    await fetchStartedPromise;
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/disconnect`, {})).status).toBe(200);
    releaseSlowFetch();
    await passPromise;

    const [afterDisconnect] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterDisconnect!.elevenlabsMcpLastStatus).toBe("disconnected");
    expect(afterDisconnect!.elevenlabsMcpToken).toBeNull();

    // 2. Снова подключаем и проверяем, что createMcpKeepalive.stop() мгновенно прерывает зависший запрос по AbortSignal
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fp.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    let aborted = false;
    let hangStarted!: () => void;
    const hangStartedPromise = new Promise<void>((r) => {
      hangStarted = r;
    });
    const hangingFetch: typeof fetch = (input, init) => {
      const urlStr = String(input);
      if (!urlStr.startsWith(fake.baseUrl) || !urlStr.includes(profileId)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              profile_id: "other",
              status: "connected",
              access_token_expires_at: new Date(clock.now().getTime() + 60 * 60_000).toISOString(),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      hangStarted();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    };

    const keepalive = createMcpKeepalive(deps, { firstDelayMs: 5, intervalMs: 60_000, fetch: hangingFetch });
    keepalive.start();
    await hangStartedPromise;
    const t0 = Date.now();
    await keepalive.stop();
    expect(aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("корректно разбирает access_token_expires_at в Unix-секундах, миллисекундах и ISO-строке и шлёт ping с id: 1 без слова keepalive", async () => {
    const { clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    async function createConnectedMcp(name: string) {
      const { keySet } = await (await send("POST", "/api/admin/key-sets", { name, elevenlabsMode: "mcp" })).json();
      const { keySet: withProf } = await (
        await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.89:8080:u:p", protocol: "http" })
      ).json();
      const profileId = withProf.elevenlabsMcpProfileId as string;
      const fp = fake.profiles.get(profileId)!;
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      fp.mcpStatus = "connected";
      fp.hasRefreshToken = true;
      fp.accessTokenExpiresAt = Math.floor(clock.now().getTime() / 1000) + 3600;
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
      return { keySetId: keySet.id as string, profileId, fakeProfile: fp };
    }

    const nowMs = clock.now().getTime();
    const nowSec = Math.floor(nowMs / 1000);

    const freshUnixSec = await createConnectedMcp("Свежий Unix-секунды");
    const expiringUnixSec = await createConnectedMcp("Истекающий Unix-секунды");
    const freshUnixMs = await createConnectedMcp("Свежий Unix-мс");
    const freshIso = await createConnectedMcp("Свежий ISO");

    // 1) Unix-секунды в будущем (+1 час) → ping НЕ нужен
    freshUnixSec.fakeProfile.accessTokenExpiresAt = nowSec + 3600;
    // 2) Unix-секунды < 20 мин (+10 мин) → ping нужен, id === 1 и без "keepalive"
    expiringUnixSec.fakeProfile.accessTokenExpiresAt = nowSec + 600;
    // 3) Число миллисекунд в будущем (+1 час) → ping НЕ нужен
    freshUnixMs.fakeProfile.accessTokenExpiresAt = nowMs + 3600_000;
    // 4) ISO-строка в будущем (+1 час) → ping НЕ нужен
    freshIso.fakeProfile.accessTokenExpiresAt = new Date(nowMs + 3600_000).toISOString();

    fake.requests.length = 0;

    await runMcpKeepalivePass(deps);

    const pings = fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/mcp"));
    expect(pings).toHaveLength(1);
    expect(pings[0]!.path).toBe(`/api/profiles/${expiringUnixSec.profileId}/mcp`);
    expect(pings[0]!.body).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(JSON.stringify(pings[0]!.body)).not.toContain("keepalive");
  });

  it("выдерживает случайную паузу 3–12 с между реальными mcpPing и мгновенно прерывает паузу по AbortSignal", async () => {
    const { clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    async function createConnectedMcp(name: string) {
      const { keySet } = await (await send("POST", "/api/admin/key-sets", { name, elevenlabsMode: "mcp" })).json();
      const { keySet: withProf } = await (
        await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.90:8080:u:p", protocol: "http" })
      ).json();
      const profileId = withProf.elevenlabsMcpProfileId as string;
      const fp = fake.profiles.get(profileId)!;
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      fp.mcpStatus = "connected";
      fp.hasRefreshToken = true;
      fp.accessTokenExpiresAt = Math.floor(clock.now().getTime() / 1000) + 300;
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
      return { keySetId: keySet.id as string, profileId, fakeProfile: fp };
    }

    const p1 = await createConnectedMcp("Профиль 1");
    const p2 = await createConnectedMcp("Профиль 2");
    const nowSec = Math.floor(clock.now().getTime() / 1000);
    p1.fakeProfile.accessTokenExpiresAt = nowSec + 300;
    p2.fakeProfile.accessTokenExpiresAt = nowSec + 300;

    // 1) Два профиля требуют ping → перед первым паузы нет, между 1-м и 2-м пауза ровно 1 раз в диапазоне 3_000..12_000 мс
    const sleepCalls: number[] = [];
    const order: string[] = [];
    const origMcpHandler = (profile: { id: string }, body: unknown) => {
      order.push(`ping:${profile.id}`);
      return { body: { jsonrpc: "2.0", id: (body as { id?: unknown })?.id ?? 1, result: {} } };
    };
    fake.setMcpHandler(origMcpHandler);

    await runMcpKeepalivePass(deps, {
      random: () => 0.5,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        order.push(`sleep:${ms}`);
      },
    });

    expect(sleepCalls).toEqual([7_500]);
    expect(order).toHaveLength(3);
    expect(order[0]).toMatch(/^ping:/);
    expect(order[1]).toBe("sleep:7500");
    expect(order[2]).toMatch(/^ping:/);

    // 2) Прерывание во время реальной паузы по AbortSignal: второй ping не отправляется и проход завершается мгновенно
    p1.fakeProfile.accessTokenExpiresAt = nowSec + 300;
    p2.fakeProfile.accessTokenExpiresAt = nowSec + 300;
    const controller = new AbortController();
    const abortedPings: string[] = [];
    fake.setMcpHandler((profile, body) => {
      abortedPings.push(profile.id);
      // После первого ping ставим короткий abort — он прервёт реальную паузу 10 с между пингами
      setTimeout(() => controller.abort(), 20);
      return { body: { jsonrpc: "2.0", id: (body as { id?: unknown })?.id ?? 1, result: {} } };
    });

    const t0 = Date.now();
    await runMcpKeepalivePass(deps, {
      pingGapMinMs: 10_000,
      pingGapMaxMs: 10_000,
      signal: controller.signal,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(abortedPings).toHaveLength(1);
  });

  it("createMcpKeepalive добавляет джиттер ±20% к интервалу следующих проходов", async () => {
    const { clock, deps } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const timers = createManualTimers(clock);
    const randomValues = [0, 0.5, 1];
    let idx = 0;

    const keepalive = createMcpKeepalive(deps, {
      firstDelayMs: 60_000,
      intervalMs: 15 * 60_000,
      jitterRatio: 0.2,
      random: () => randomValues[idx++] ?? 0.5,
      timers,
    });

    keepalive.start();
    expect(timers.pending().map((t) => t.ms)).toEqual([60_000]);

    const scheduledIntervals: number[] = [];
    for (let step = 0; step < 3; step++) {
      timers.fireNext();
      await keepalive.idle();
      const next = timers.pending();
      expect(next).toHaveLength(1);
      scheduledIntervals.push(next[0]!.ms);
    }

    expect(scheduledIntervals).toEqual([
      12 * 60_000, // 0.8 * 15 мин
      15 * 60_000, // 1.0 * 15 мин
      18 * 60_000, // 1.2 * 15 мин
    ]);

    await keepalive.stop();
    expect(timers.pending()).toEqual([]);
  });
});

describe("Antidebot MCP: регрессионные проверки безопасности и гонок", () => {
  it("DELETE /api/admin/key-sets/:id при архивации с идущими работами (или видео в lateWatchUntil) НЕ очищает токен и НЕ удаляет профиль Antidebot", async () => {
    const { db, clock, fake, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    // Набор 1: есть активная работа (status: running)
    const { keySet: ksActive } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Active", elevenlabsMode: "mcp" })).json();
    const { keySet: ksActiveProf } = await (
      await send("POST", `/api/admin/key-sets/${ksActive.id}/antidebot/profile`, { proxy: "203.0.113.10:8080:u:p", protocol: "http" })
    ).json();
    const profActiveId = ksActiveProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${ksActive.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profActiveId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${ksActive.id}/antidebot/mcp/finalize`, {});

    const user = (await loginAs(db, { keySetId: null })).user;
    await db.insert(generations).values({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: ksActive.id,
      userId: user.id,
      clientId: randomUUID(),
      prompt: "running job",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "running",
      deadlineAt: new Date(clock.now().getTime() + 60_000),
    });

    const delActive = await send("DELETE", `/api/admin/key-sets/${ksActive.id}`);
    expect(delActive.status).toBe(200);
    expect(await delActive.json()).toEqual({ deleted: false, archived: true });
    // Токен и URL сохранены, профиль в Antidebot жив и подключён
    const [rowActive] = await db.select().from(keySets).where(eq(keySets.id, ksActive.id));
    expect(rowActive!.archivedAt).not.toBeNull();
    expect(rowActive!.enabled).toBe(false);
    expect(rowActive!.elevenlabsMcpToken).toBeTruthy();
    expect(rowActive!.elevenlabsMcpUrl).toBeTruthy();
    expect(fake.profiles.has(profActiveId)).toBe(true);
    expect(fake.profiles.get(profActiveId)!.mcpStatus).toBe("connected");

    // Набор 2: есть только завершённая работа (running === false) → профиль отключается и удаляется, токен обнуляется
    const { keySet: ksDone } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Done", elevenlabsMode: "mcp" })).json();
    const { keySet: ksDoneProf } = await (
      await send("POST", `/api/admin/key-sets/${ksDone.id}/antidebot/profile`, { proxy: "203.0.113.11:8080:u:p", protocol: "http" })
    ).json();
    const profDoneId = ksDoneProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${ksDone.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profDoneId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${ksDone.id}/antidebot/mcp/finalize`, {});

    await db.insert(generations).values({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: ksDone.id,
      userId: user.id,
      clientId: randomUUID(),
      prompt: "completed job",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "completed",
      deadlineAt: clock.now(),
    });

    const delDone = await send("DELETE", `/api/admin/key-sets/${ksDone.id}`);
    expect(delDone.status).toBe(200);
    expect(await delDone.json()).toEqual({ deleted: false, archived: true });
    const [rowDone] = await db.select().from(keySets).where(eq(keySets.id, ksDone.id));
    expect(rowDone!.archivedAt).not.toBeNull();
    expect(rowDone!.elevenlabsMcpToken).toBeNull();
    expect(rowDone!.elevenlabsMcpUrl).toBeNull();
    expect(fake.profiles.has(profDoneId)).toBe(false);
  });

  it("сериализует финализацию POST /antidebot/mcp/finalize: два параллельных запроса вызывают rotateToken ровно 1 раз", async () => {
    const { fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Parallel Status", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.12:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";

    let rotateCount = 0;
    fake.setOnRotateToken(async () => {
      rotateCount += 1;
      await new Promise((r) => setTimeout(r, 40));
    });

    const [r1, r2] = await Promise.all([
      send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {}),
      send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {}),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect((await r1.json()).connectedInApp).toBe(true);
    expect((await r2.json()).connectedInApp).toBe(true);
    expect(rotateCount).toBe(1);
  });

  it("GET /antidebot/mcp/status строго читающий (даже с ?finalize=1), а параллельный disconnect не затирается запоздалым finalize", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP ReadOnly & Disconnect Race", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.21:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";

    // 1. GET с ?finalize=1 не вызывает rotateToken, не останавливает браузер и не меняет БД
    fake.requests.length = 0;
    const getRes = await send("GET", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/status?finalize=1`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ status: "connected", connectedInApp: false, browserStopped: false });
    expect(fake.requests.some((r) => r.path.includes("/token/rotate"))).toBe(false);
    expect(fake.requests.some((r) => r.path.endsWith("/stop"))).toBe(false);
    const [rowAfterGet] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(rowAfterGet!.elevenlabsMcpLastStatus).toBe("pending");
    expect(rowAfterGet!.elevenlabsMcpToken).toBeNull();

    // 2. Пока finalize ждёт rotateToken, параллельно вызывается disconnect → оба сериализуются под inko_mcp_finalize,
    // и disconnect в итоге очищает токен после завершения finalize.
    let releaseRotate!: () => void;
    let rotateStarted!: () => void;
    const rotateStartedPromise = new Promise<void>((r) => {
      rotateStarted = r;
    });
    fake.setOnRotateToken(async () => {
      rotateStarted();
      await new Promise<void>((r) => {
        releaseRotate = r;
      });
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
    await rotateStartedPromise;

    const discPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/disconnect`, {});

    releaseRotate();
    const [finalizeRes, discRes] = await Promise.all([finalizePromise, discPromise]);
    expect(finalizeRes.status).toBe(200);
    expect(discRes.status).toBe(200);

    const [rowFinal] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(rowFinal!.elevenlabsMcpLastStatus).toBe("disconnected");
    expect(rowFinal!.elevenlabsMcpToken).toBeNull();
    expect(rowFinal!.elevenlabsMcpUrl).toBeNull();

    // 3. Принудительная финализация (force: true) запрещена, пока у набора есть активная генерация (409)
    fake.setOnRotateToken(undefined);
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);
    const workerUser = (await loginAs(db, { keySetId: null })).user;
    const runningId = newId();
    await db.insert(generations).values({
      id: runningId,
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: keySet.id,
      userId: workerUser.id,
      clientId: randomUUID(),
      prompt: "active job during force finalize",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "running",
      deadlineAt: new Date(Date.now() + 60_000),
    });
    const forceBlocked = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    expect(forceBlocked.status).toBe(409);

    // После завершения работы force: true снова разрешён и перевыпускает токен
    const tokenBeforeForce = fake.profiles.get(profileId)!.gatewayToken;
    await db.update(generations).set({ status: "completed" }).where(eq(generations.id, runningId));
    const forceAllowed = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    expect(forceAllowed.status).toBe(200);
    expect(fake.profiles.get(profileId)!.gatewayToken).not.toBe(tokenBeforeForce);
  });

  it("POST /antidebot/mcp/finalize не держит транзакцию БД во время mcpRotateToken и при force: true не теряет новый токен, если во время ротации стартовала работа", async () => {
    const { db, clock, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Rotate Safe", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.27:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);
    const oldToken = fake.profiles.get(profileId)!.gatewayToken;

    let rotateStarted!: () => void;
    let releaseRotate!: () => void;
    const rotateStartedPromise = new Promise<void>((r) => (rotateStarted = r));
    fake.setOnRotateToken(async () => {
      rotateStarted();
      await new Promise<void>((r) => (releaseRotate = r));
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    await rotateStartedPromise;

    // 1. Во время сетевого mcpRotateToken строка key_sets не заблокирована транзакцией БД: параллельный UPDATE проходит сразу.
    const updatePromise = db.update(keySets).set({ note: "updated-mid-rotate" }).where(eq(keySets.id, keySet.id));
    await expect(
      Promise.race([
        updatePromise.then(() => "ok"),
        new Promise<string>((r) => setTimeout(() => r("blocked"), 500)),
      ]),
    ).resolves.toBe("ok");

    // 2. Пока шлюз ротирует токен, стартовала генерация — после успешной ротации новый токен обязан сохраниться, чтобы не оставить отозванный!
    const workerUser = (await loginAs(db, { keySetId: null })).user;
    await db.insert(generations).values({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: keySet.id,
      userId: workerUser.id,
      clientId: randomUUID(),
      prompt: "started mid rotate",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "running",
      deadlineAt: new Date(clock.now().getTime() + 60_000),
    });

    releaseRotate();
    const res = await finalizePromise;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "connected", connectedInApp: true });
    expect(fake.profiles.get(profileId)!.gatewayToken).not.toBe(oldToken);

    // Проверка ключа подтверждает, что в БД сохранён именно новый рабочий токен
    const checkRes = await send("POST", `/api/admin/key-sets/${keySet.id}/check`, {});
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toEqual({ ok: true, problems: [] });
  });

  it("POST /antidebot/check-proxy при ok=true снимает красный статус quarantined/error", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Proxy Recovery", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.22:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    // 1) Без токена, но в статусе error → после успешного check-proxy статус становится disconnected
    await db
      .update(keySets)
      .set({ elevenlabsMcpLastStatus: "error", elevenlabsMcpLastError: "proxy timeout" })
      .where(eq(keySets.id, keySet.id));
    const check1 = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {});
    expect(check1.status).toBe(200);
    expect(await check1.json()).toMatchObject({
      ok: true,
      keySet: { elevenlabsMcpLastStatus: "disconnected", elevenlabsMcpLastError: null },
    });

    // 2) Подключённый набор в статусе quarantined → после успешного check-proxy возвращается в connected
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
    await db
      .update(keySets)
      .set({ elevenlabsMcpLastStatus: "quarantined", elevenlabsMcpLastError: "proxy quarantined" })
      .where(eq(keySets.id, keySet.id));

    const check2 = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {});
    expect(check2.status).toBe(200);
    expect(await check2.json()).toMatchObject({
      ok: true,
      keySet: { elevenlabsMcpLastStatus: "connected", elevenlabsMcpLastError: null },
    });
  });

  it("split-credits сверяет expectedUserIds под блокировкой и отклоняет с 409 при смене состава получателей", async () => {
    const { db, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Expected Users", elevenlabsMode: "mcp" })).json();
    const u1 = (await loginAs(db, { email: "exp1@test.local", keySetId: keySet.id })).user;
    const u2 = (await loginAs(db, { email: "exp2@test.local", keySetId: keySet.id })).user;
    const u3 = (await loginAs(db, { email: "exp3@test.local", keySetId: null })).user;

    // Несовпадающий состав (ожидали u1+u3, а привязаны u1+u2) → 409, баланс 0
    const mismatch = await send("POST", `/api/admin/key-sets/${keySet.id}/split-credits`, {
      totalCredits: 100,
      clientId: "split-expected-mismatch",
      expectedUserIds: [u1.id, u3.id],
    });
    expect(mismatch.status).toBe(409);
    expect((await mismatch.json()).message).toContain("Состав привязанных пользователей изменился");

    // Совпадающий состав (в обратном порядке) → 200
    const matched = await send("POST", `/api/admin/key-sets/${keySet.id}/split-credits`, {
      totalCredits: 100,
      clientId: "split-expected-ok",
      expectedUserIds: [u2.id, u1.id],
    });
    expect(matched.status).toBe(200);
    expect((await matched.json()).grants).toHaveLength(2);
  });

  it("boundUsers считает траты только по текущему набору ключей: траты на наборе A не попадают в набор B", async () => {
    const { db, clock, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet: setA } = await (await send("POST", "/api/admin/key-sets", { name: "Набор A", elevenlabsMode: "mcp" })).json();
    const { keySet: setB } = await (await send("POST", "/api/admin/key-sets", { name: "Набор B", elevenlabsMode: "mcp" })).json();

    // Клиент сначала на наборе A, тратит 100, потом переводится на набор B
    const clientUser = (await loginAs(db, { email: "mover@test.local", keySetId: setA.id })).user;
    const genA = newId();
    const now = clock.now();
    await db.insert(generations).values({
      id: genA,
      providerTaskId: newProviderTaskId(),
      provider: "runware",
      keySetId: setA.id,
      userId: clientUser.id,
      clientId: randomUUID(),
      prompt: "gen on A",
      modelId: "flux",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 100,
      priceTotal: 100,
      priceVersion: "v1",
      status: "completed",
      deadlineAt: now,
      createdAt: now,
    });
    await db.insert(creditOperations).values({
      id: newId(),
      userId: clientUser.id,
      kind: "charge",
      amount: -100,
      balanceAfter: 0,
      generationId: genA,
      createdAt: now,
    });

    // Переводим клиента на набор B
    expect((await send("PATCH", `/api/admin/users/${clientUser.id}`, { keySetId: setB.id })).status).toBe(200);

    const listBody = await (await send("GET", "/api/admin/key-sets")).json();
    const ksB = listBody.keySets.find((item: { id: string }) => item.id === setB.id);
    expect(ksB.boundUsers).toHaveLength(1);
    expect(ksB.boundUsers[0]).toMatchObject({ id: clientUser.id, spentTotal: 0, spentLast30Days: 0 });
  });

  it("keepalive не портит статус при сбое stateless ping, если контрольный mcpStatus всё ещё connected и токен не просрочен; убирает архивные профили после завершения работ", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });

    // 1) Сбой stateless ping при живом непросроченном токене → elevenlabsMcpLastError остаётся null
    const { keySet: ksPing } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Ping Soft", elevenlabsMode: "mcp" })).json();
    const { keySet: ksPingProf } = await (
      await send("POST", `/api/admin/key-sets/${ksPing.id}/antidebot/profile`, { proxy: "203.0.113.23:8080:u:p", protocol: "http" })
    ).json();
    const pingProfId = ksPingProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${ksPing.id}/antidebot/mcp/connect`, {});
    const fpPing = fake.profiles.get(pingProfId)!;
    fpPing.mcpStatus = "connected";
    fpPing.accessTokenExpiresAt = new Date(clock.now().getTime() + 10 * 60_000).toISOString();
    await send("POST", `/api/admin/key-sets/${ksPing.id}/antidebot/mcp/finalize`, {});

    fake.setMcpHandler(() => ({ httpStatus: 400, body: { error: "session_required", detail: "Missing Mcp-Session-Id" } }));
    await runMcpKeepalivePass(deps);
    const [rowPing] = await db.select().from(keySets).where(eq(keySets.id, ksPing.id));
    expect(rowPing!.elevenlabsMcpLastStatus).toBe("connected");
    expect(rowPing!.elevenlabsMcpLastError).toBeNull();

    // Если же токен уже просрочен и ping упал → ошибка записывается
    fpPing.accessTokenExpiresAt = new Date(clock.now().getTime() - 60_000).toISOString();
    await runMcpKeepalivePass(deps);
    const [rowPingExpired] = await db.select().from(keySets).where(eq(keySets.id, ksPing.id));
    expect(rowPingExpired!.elevenlabsMcpLastError).toBeTruthy();

    // 2) Автоуборка архивного MCP-профиля после завершения активной генерации
    const { keySet: ksArch } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Archived Cleanup", elevenlabsMode: "mcp" })).json();
    const { keySet: ksArchProf } = await (
      await send("POST", `/api/admin/key-sets/${ksArch.id}/antidebot/profile`, { proxy: "203.0.113.24:8080:u:p", protocol: "http" })
    ).json();
    const archProfId = ksArchProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${ksArch.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(archProfId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${ksArch.id}/antidebot/mcp/finalize`, {});

    const user = (await loginAs(db, { keySetId: null })).user;
    const activeGenId = newId();
    await db.insert(generations).values({
      id: activeGenId,
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: ksArch.id,
      userId: user.id,
      clientId: randomUUID(),
      prompt: "running job",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "running",
      deadlineAt: new Date(clock.now().getTime() + 60_000),
    });

    // Архивация с активной работой оставляет профиль живым
    expect((await send("DELETE", `/api/admin/key-sets/${ksArch.id}`)).status).toBe(200);
    await runMcpKeepalivePass(deps);
    expect(fake.profiles.has(archProfId)).toBe(true);

    // Генерация завершилась → следующий проход keepalive отключает MCP, удаляет профиль и чистит поля в БД
    await db.update(generations).set({ status: "completed" }).where(eq(generations.id, activeGenId));
    await runMcpKeepalivePass(deps);
    expect(fake.profiles.has(archProfId)).toBe(false);
    const [rowArchCleaned] = await db.select().from(keySets).where(eq(keySets.id, ksArch.id));
    expect(rowArchCleaned!.elevenlabsMcpProfileId).toBeNull();
    expect(rowArchCleaned!.elevenlabsMcpToken).toBeNull();
    expect(rowArchCleaned!.elevenlabsMcpUrl).toBeNull();
  });

  it("CIMD: /oauth/client-metadata.json всегда 404; mcp/connect передаёт публичный client_id независимо от PUBLIC_BASE_URL и переводит 409 Antidebot в понятную ошибку", async () => {
    // 1. Даже при https PUBLIC_BASE_URL свой CIMD-маршрут не публикуется, а в Antidebot уходит публичный VS Code client_id
    const withHttps = await setupWithFakeAntidebot({ publicBaseUrl: "https://studio.example.com/" });
    expect((await withHttps.app.request("/oauth/client-metadata.json")).status).toBe(404);

    const { keySet: ksHttps } = await (
      await withHttps.send("POST", "/api/admin/key-sets", { name: "MCP Default CIMD", elevenlabsMode: "mcp" })
    ).json();
    await withHttps.send("POST", `/api/admin/key-sets/${ksHttps.id}/antidebot/profile`, {
      proxy: "203.0.113.25:8080:u:p",
      protocol: "http",
    });
    withHttps.fake.requests.length = 0;
    const connRes = await withHttps.send("POST", `/api/admin/key-sets/${ksHttps.id}/antidebot/mcp/connect`, {});
    expect(connRes.status).toBe(200);
    const connectCall = withHttps.fake.requests.find((r) => r.method === "POST" && r.path.endsWith("/mcp/connect"));
    expect(connectCall?.body).toMatchObject({
      client_id: "https://vscode.dev/oauth/client-metadata.json",
    });

    // 2. Без PUBLIC_BASE_URL и с кастомным ELEVENLABS_MCP_CLIENT_ID передаётся кастомный client_id
    const customClientId = "https://cursor.com/oauth/client-metadata.json";
    const withCustom = await setupWithFakeAntidebot({ oauthClientId: customClientId });
    expect((await withCustom.app.request("/oauth/client-metadata.json")).status).toBe(404);
    const { keySet: ksCustom } = await (
      await withCustom.send("POST", "/api/admin/key-sets", { name: "MCP Custom CIMD", elevenlabsMode: "mcp" })
    ).json();
    await withCustom.send("POST", `/api/admin/key-sets/${ksCustom.id}/antidebot/profile`, {
      proxy: "203.0.113.26:8080:u:p",
      protocol: "http",
    });
    withCustom.fake.requests.length = 0;
    const connCustom = await withCustom.send("POST", `/api/admin/key-sets/${ksCustom.id}/antidebot/mcp/connect`, {});
    expect(connCustom.status).toBe(200);
    const connectCallCustom = withCustom.fake.requests.find((r) => r.method === "POST" && r.path.endsWith("/mcp/connect"));
    expect(connectCallCustom?.body).toMatchObject({
      client_id: customClientId,
    });

    // 3. При 409 callback_port_in_use от Antidebot админ получает 409 с понятным русским сообщением
    withCustom.fake.setMcpConnectHandler(() => ({
      httpStatus: 409,
      body: { error: "callback_port_in_use", detail: "Port 33418 is already in use by another OAuth login" },
    }));
    const conflictRes = await withCustom.send("POST", `/api/admin/key-sets/${ksCustom.id}/antidebot/mcp/connect`, {});
    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json();
    expect(conflictBody).toEqual({
      error: "conflict",
      message: "Сейчас уже идёт подключение другого профиля. Завершите его или повторите через минуту",
    });
  });

  it("POST /antidebot/mcp/disconnect сначала очищает токен и URL в БД и только потом вызывает Antidebot mcpDisconnect", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Disconnect Order", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.13:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    let tokenInDbDuringRemoteDisconnect: string | null | undefined = "not-checked";
    let urlInDbDuringRemoteDisconnect: string | null | undefined = "not-checked";
    fake.setOnDisconnect(async () => {
      const [row] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
      tokenInDbDuringRemoteDisconnect = row?.elevenlabsMcpToken;
      urlInDbDuringRemoteDisconnect = row?.elevenlabsMcpUrl;
    });

    const res = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/disconnect`, {});
    expect(res.status).toBe(200);
    expect(tokenInDbDuringRemoteDisconnect).toBeNull();
    expect(urlInDbDuringRemoteDisconnect).toBeNull();
  });

  it("KeySetRegistry.entry(id) дедуплицирует параллельную холодную загрузку и создаёт ровно один MCP-адаптер", async () => {
    const { db, config, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Cold Load", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.14:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    const selectSpy = vi.spyOn(db, "select");
    const registry = createKeySetRegistry({ config: { ...config, imageProvider: "elevenlabs" }, db });
    const [status, access] = await Promise.all([registry.status(keySet.id), registry.access(keySet.id), registry.load([keySet.id])]);
    expect(status?.id).toBe(keySet.id);
    expect(access?.elevenlabs).toBeDefined();
    expect(registry.adapters()).toHaveLength(1);
    // Три параллельных вызова (status + access + load) сделали ровно 1 чтение key_sets (второе чтение — service_settings в access)
    expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(2);
    selectSpy.mockRestore();
    const a1 = registry.adapter("elevenlabs", keySet.id);
    await registry.load([keySet.id]);
    const a2 = registry.adapter("elevenlabs", keySet.id);
    expect(a1).toBeDefined();
    expect(a1).toBe(a2);
  });

  it("keepalive не переводит connected-набор в ошибку при разовом транзитном сбое mcpStatus (502/сеть), а пишет ошибку только после серии подряд", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Transient", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.31:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    const fail502: typeof fetch = async () => new Response(JSON.stringify({ detail: "bad gateway" }), { status: 502, headers: { "content-type": "application/json" } });

    // 1-й и 2-й транзитный 502 не выставляют elevenlabsMcpLastError
    await runMcpKeepalivePass(deps, { fetch: fail502 });
    const [after1] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(after1!.elevenlabsMcpLastStatus).toBe("connected");
    expect(after1!.elevenlabsMcpLastError).toBeNull();

    await runMcpKeepalivePass(deps, { fetch: fail502 });
    const [after2] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(after2!.elevenlabsMcpLastError).toBeNull();

    // 3-й подряд транзитный сбой уже фиксируется в elevenlabsMcpLastError
    await runMcpKeepalivePass(deps, { fetch: fail502 });
    const [after3] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(after3!.elevenlabsMcpLastError).toBeTruthy();

    // Восстановление сбрасывает счётчик и ошибку
    await runMcpKeepalivePass(deps);
    const [afterRecovery] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterRecovery!.elevenlabsMcpLastError).toBeNull();
  });

  it("межпроцессная блокировка mcp/finalize: ждёт pg_advisory_lock другой копии и не вызывает повторный rotateToken", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Cross-Process", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.32:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";

    let rotateCount = 0;
    fake.setOnRotateToken(async () => {
      rotateCount += 1;
    });

    // Имитируем вторую копию сервера (blue/green): она держит pg_advisory_lock('inko_mcp_finalize', keySet.id)
    const otherCopy = await testDb.current.pool.connect();
    try {
      await otherCopy.query("select pg_advisory_lock(hashtext('inko_mcp_finalize'), hashtext($1))", [keySet.id]);
      const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

      // Пока вторая копия держит advisory lock, первая копия НЕ должна вызывать mcpRotateToken!
      await new Promise((r) => setTimeout(r, 80));
      expect(rotateCount).toBe(0);

      // Вторая копия завершает финализацию и сохраняет подключённый токен в БД
      const { cipherOf, sealMcpToken } = await import("@server/key-sets/repo");
      const cipher = cipherOf(testConfig());
      await db
        .update(keySets)
        .set({
          elevenlabsMcpToken: sealMcpToken(cipher, keySet.id, "adb_mcp_winner_token"),
          elevenlabsMcpUrl: `${fake.baseUrl}/api/profiles/${profileId}/mcp`,
          elevenlabsMcpLastStatus: "connected",
          elevenlabsMcpConnectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(keySets.id, keySet.id));
      await otherCopy.query("select pg_advisory_unlock(hashtext('inko_mcp_finalize'), hashtext($1))", [keySet.id]);

      const res = await finalizePromise;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "connected", connectedInApp: true, browserStopped: false });
      expect(rotateCount).toBe(0);
    } finally {
      await otherCopy.query("select pg_advisory_unlock_all()").catch(() => {});
      otherCopy.release();
    }
  });

  it("смена профиля Antidebot и переподключение MCP очищают кэш provider_media набора", async () => {
    const { db, fake, send, admin } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Media Cache", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.33:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    const refId = newId();
    await db.insert(references).values({
      id: refId,
      userId: admin.user.id,
      source: "upload",
      kind: "image",
      fileKey: `u/${admin.user.id}/reference/${refId}.webp`,
      width: 512,
      height: 512,
    });
    const seedMedia = async (mediaId: string) => {
      await db
        .insert(providerMedia)
        .values({ referenceId: refId, provider: "elevenlabs", keySetId: keySet.id, mediaId, uploadedAt: new Date() })
        .onConflictDoUpdate({
          target: [providerMedia.referenceId, providerMedia.provider],
          set: { keySetId: keySet.id, mediaId, uploadedAt: new Date() },
        });
    };

    // 1. Финализация MCP очищает старый provider_media для elevenlabs этого набора
    await seedMedia("el_asset_before_finalize");
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);
    expect(await db.select().from(providerMedia).where(eq(providerMedia.keySetId, keySet.id))).toEqual([]);

    // 2. Смена профиля Antidebot тоже очищает provider_media набора
    await seedMedia("el_asset_before_profile_swap");
    expect(
      (await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.34:8080:u:p", protocol: "http" })).status,
    ).toBe(200);
    expect(await db.select().from(providerMedia).where(eq(providerMedia.keySetId, keySet.id))).toEqual([]);
  });

  it("keepalive: единичный транзитный сбой mcpPing + контрольного mcpStatus уважает порог TRANSIENT_ERROR_THRESHOLD = 3", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Ping Transient", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.32:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    // Токен истекает через 5 минут (< KEEPALIVE_REFRESH_MARGIN_MS = 20 мин) — каждый проход запускает mcpPing
    fake.profiles.get(profileId)!.accessTokenExpiresAt = new Date(clock.now().getTime() + 5 * 60_000).toISOString();
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});

    const streaks = new Map<string, number>();
    let pingCalls = 0;
    const flakyFetch = (): typeof fetch => {
      let statusCallsForProfile = 0;
      return async (url, init) => {
        const s = String(url);
        if (!s.startsWith(fake.baseUrl)) return fetch(url, init);
        if (s.endsWith("/mcp/status")) {
          statusCallsForProfile += 1;
          // 1-й mcpStatus успешен (connected, истекает скоро), контрольный 2-й mcpStatus падает с 502
          if (statusCallsForProfile === 1) return fetch(url, init);
          return new Response(JSON.stringify({ detail: "control status 502" }), { status: 502, headers: { "content-type": "application/json" } });
        }
        // mcpPing падает с 502
        pingCalls += 1;
        return new Response(JSON.stringify({ detail: "ping 502" }), { status: 502, headers: { "content-type": "application/json" } });
      };
    };

    // 1-й и 2-й сбои mcpPing + контрольного mcpStatus не должны мгновенно писать elevenlabsMcpLastError
    await runMcpKeepalivePass(deps, { fetch: flakyFetch(), transientStreaks: streaks });
    expect(pingCalls).toBe(1);
    const [p1] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(p1!.elevenlabsMcpLastStatus).toBe("connected");
    expect(p1!.elevenlabsMcpLastError).toBeNull();

    await runMcpKeepalivePass(deps, { fetch: flakyFetch(), transientStreaks: streaks });
    expect(pingCalls).toBe(2);
    const [p2] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(p2!.elevenlabsMcpLastError).toBeNull();

    // 3-й подряд транзитный сбой фиксируется
    await runMcpKeepalivePass(deps, { fetch: flakyFetch(), transientStreaks: streaks });
    expect(pingCalls).toBe(3);
    const [p3] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(p3!.elevenlabsMcpLastError).toBeTruthy();
  });

  it("POST /antidebot/mcp/finalize (force: true) сохраняет новый токен, даже если во время ротации набор переименовали или прогнали check-proxy", async () => {
    const { clock, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Rename Race", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.41:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;
    await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);
    const oldToken = fake.profiles.get(profileId)!.gatewayToken;

    let rotateStarted!: () => void;
    let releaseRotate!: () => void;
    const rotateStartedPromise = new Promise<void>((r) => (rotateStarted = r));
    fake.setOnRotateToken(async () => {
      rotateStarted();
      await new Promise<void>((r) => (releaseRotate = r));
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    await rotateStartedPromise;

    // Сдвигаем часы, чтобы updatedAt гарантированно изменился от переименования и check-proxy
    clock.advance(5_000);
    expect((await send("PATCH", `/api/admin/key-sets/${keySet.id}`, { name: "MCP Rename Race Updated" })).status).toBe(200);
    clock.advance(5_000);
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {})).status).toBe(200);

    releaseRotate();
    const res = await finalizePromise;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "connected", connectedInApp: true });
    expect(fake.profiles.get(profileId)!.gatewayToken).not.toBe(oldToken);

    // Проверка ключа подтверждает, что в БД записан именно новый рабочий токен
    const checkRes = await send("POST", `/api/admin/key-sets/${keySet.id}/check`, {});
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toEqual({ ok: true, problems: [] });
  });

  it("параллельная смена профиля POST /antidebot/profile удаляет именно замещённый профиль (не оставляет сирот)", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Parallel Profile", elevenlabsMode: "mcp" })).json();
    const first = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.50:8080:u:p", protocol: "http" })
    ).json();
    const initialProfileId = first.keySet.elevenlabsMcpProfileId as string;

    const [r1, r2] = await Promise.all([
      send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.51:8080:u:p", protocol: "http" }),
      send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.52:8080:u:p", protocol: "http" }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);

    const [finalRow] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    const winnerId = finalRow!.elevenlabsMcpProfileId!;
    expect(winnerId).not.toBe(initialProfileId);
    // В Antidebot должен остаться РОВНО один профиль — победитель; исходный и конфликтный удалены!
    expect([...fake.profiles.keys()]).toEqual([winnerId]);
  });

  it("Audit9 F2: mcp/connect и mcp/finalize (в т.ч. force: false) возвращают 409 при активных работах, а во время ротации/переподключения статус pending блокирует MCP-доступ в реестре и откатывается при ошибке шлюза", async () => {
    const { db, clock, config, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP Pending Window", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.60:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    // Первичное подключение
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    const registry = createKeySetRegistry({ config: { ...config, imageProvider: "elevenlabs" }, db });
    expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();

    // 1. Активная генерация на подключённом наборе → mcp/connect возвращает 409 и не дёргает Antidebot
    const workerUser = (await loginAs(db, { keySetId: null })).user;
    const runningId = newId();
    await db.insert(generations).values({
      id: runningId,
      providerTaskId: newProviderTaskId(),
      provider: "elevenlabs",
      keySetId: keySet.id,
      userId: workerUser.id,
      clientId: randomUUID(),
      prompt: "active job during reconnect",
      modelId: "gpt-image-2.5-flare",
      kind: "image",
      params: { resolution: "1K", aspect: "1:1" },
      count: 1,
      pricePerImage: 10,
      priceTotal: 10,
      priceVersion: "v1",
      status: "running",
      deadlineAt: new Date(clock.now().getTime() + 60_000),
    });

    fake.requests.length = 0;
    const connectBlocked = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
    expect(connectBlocked.status).toBe(409);
    expect(fake.requests.some((r) => r.path.endsWith("/mcp/connect"))).toBe(false);

    // 2. Даже если набор уже переведён в pending (со старым рабочим токеном), mcp/finalize с force: false при активной работе → 409
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "pending" }).where(eq(keySets.id, keySet.id));
    fake.requests.length = 0;
    const finalizeBlocked = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: false });
    expect(finalizeBlocked.status).toBe(409);
    expect(fake.requests.some((r) => r.path.includes("/token/rotate"))).toBe(false);

    // Завершаем активную работу и возвращаем статус connected
    await db.update(generations).set({ status: "completed" }).where(eq(generations.id, runningId));
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "connected" }).where(eq(keySets.id, keySet.id));

    // 3. Во время force: true ротации статус временно "pending" и реестр не отдаёт MCP для новых запусков
    let rotateStarted!: () => void;
    let releaseRotate!: () => void;
    const rotateStartedPromise = new Promise<void>((r) => (rotateStarted = r));
    fake.setOnRotateToken(async () => {
      rotateStarted();
      await new Promise<void>((r) => (releaseRotate = r));
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    await rotateStartedPromise;

    const [rowMidRotate] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(rowMidRotate!.elevenlabsMcpLastStatus).toBe("pending");
    registry.invalidate(keySet.id);
    expect((await registry.access(keySet.id))?.elevenlabs).toBeUndefined();

    releaseRotate();
    const finalizeOk = await finalizePromise;
    expect(finalizeOk.status).toBe(200);
    registry.invalidate(keySet.id);
    expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();

    // 4. При 409/400 отказе mcpRotateToken (до ротации) статус аккуратно возвращается из "pending" обратно в "connected"
    fake.setOnRotateToken(undefined);
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/token/rotate`)) {
        return new Response(JSON.stringify({ detail: "rotate conflict" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    });
    try {
      const failedRotate = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
      expect(failedRotate.status).toBe(422);
    } finally {
      fetchSpy.mockRestore();
    }

    const [rowAfterFail] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(rowAfterFail!.elevenlabsMcpLastStatus).toBe("connected");
    registry.invalidate(keySet.id);
    expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();
  });

  it("Audit10 F1: /check и /antidebot/check-proxy не перетирают pending и check-proxy из pending не откатывает новый connected-токен", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP F1 Pending Guard", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.71:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    // Подключаем MCP и финализируем
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // 1. Переводим набор в pending в БД (имитируем идущее переподключение / ротацию), пока Antidebot отвечает connected
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "pending" }).where(eq(keySets.id, keySet.id));
    const [checkRes, proxyRes] = await Promise.all([
      send("POST", `/api/admin/key-sets/${keySet.id}/check`, {}),
      send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {}),
    ]);
    expect(checkRes.status).toBe(200);
    expect(proxyRes.status).toBe(200);

    const [afterParallel] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterParallel!.elevenlabsMcpLastStatus).toBe("pending");

    // 2. check-proxy стартует во время pending, за время запроса финализация выдаёт новый connected-токен — check-proxy НЕ откатывает статус на pending
    let proxyStarted!: () => void;
    let releaseProxy!: () => void;
    const proxyStartedPromise = new Promise<void>((r) => (proxyStarted = r));
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/check-proxy`)) {
        proxyStarted();
        await new Promise<void>((r) => (releaseProxy = r));
      }
      return origFetch(input, init);
    });
    try {
      const slowProxyPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {});
      await proxyStartedPromise;

      const finRes = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
      expect(finRes.status).toBe(200);
      expect(await finRes.json()).toMatchObject({ status: "connected", connectedInApp: true });

      releaseProxy();
      const slowProxyRes = await slowProxyPromise;
      expect(slowProxyRes.status).toBe(200);
    } finally {
      fetchSpy.mockRestore();
    }

    const [afterRace] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterRace!.elevenlabsMcpLastStatus).toBe("connected");
  });

  it("Audit10 F2: mcp/connect атомарно ставит pending до сетевого вызова Antidebot и откатывает статус при ошибке", async () => {
    const { db, config, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP F2 Atomic Pending", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.72:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    const registry = createKeySetRegistry({ config: { ...config, imageProvider: "elevenlabs" }, db });
    expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();

    // 1. Во время сетевого вызова mcpConnect в БД уже стоит pending
    let connectStarted!: () => void;
    let releaseConnect!: () => void;
    const connectStartedPromise = new Promise<void>((r) => (connectStarted = r));
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        connectStarted();
        await new Promise<void>((r) => (releaseConnect = r));
        return new Response(JSON.stringify({ detail: "connect failed 400" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return origFetch(input, init);
    });

    try {
      const connectPromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      await connectStartedPromise;

      const [midRow] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
      expect(midRow!.elevenlabsMcpLastStatus).toBe("pending");
      registry.invalidate(keySet.id);
      expect((await registry.access(keySet.id))?.elevenlabs).toBeUndefined();

      releaseConnect();
      const failedRes = await connectPromise;
      expect(failedRes.status).toBe(422);
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. После ошибки mcpConnect статус откатился обратно в connected
    const [restoredRow] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(restoredRow!.elevenlabsMcpLastStatus).toBe("connected");
    registry.invalidate(keySet.id);
    expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();
  });

  it("Audit10 F3: keepalive пропускает свежий pending (< 15 мин), но восстанавливает протухший pending (> 15 мин) при connected на Antidebot", async () => {
    const { db, clock, config, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP F3 Stale Pending", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.73:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // Подписываемся на уведомления пользователя этого набора
    const boundUser = (await loginAs(db, { keySetId: keySet.id })).user;
    const events: unknown[] = [];
    const unsubscribe = deps.bus.subscribe(boundUser.id, (ev) => events.push(ev));
    const registry = createKeySetRegistry({ config: { ...config, imageProvider: "elevenlabs" }, db });

    try {
      // Ставим свежий pending (checkedAt = текущее время)
      await db.update(keySets)
        .set({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: clock.now(), updatedAt: clock.now() })
        .where(eq(keySets.id, keySet.id));

      // 1. Через 10 минут (< PENDING_STALE_MS = 15 мин) keepalive пропускает pending
      clock.advance(10 * 60_000);
      await runMcpKeepalivePass({ ...deps, keySets: registry });
      const [stillPending] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
      expect(stillPending!.elevenlabsMcpLastStatus).toBe("pending");
      expect((await registry.access(keySet.id))?.elevenlabs).toBeUndefined();

      // 2. Через ещё 6 минут (> 15 мин), если Antidebot сам всё ещё в pending — остаётся pending
      clock.advance(6 * 60_000);
      fake.profiles.get(profileId)!.mcpStatus = "pending";
      await runMcpKeepalivePass({ ...deps, keySets: registry });
      const [stillPendingOnGateway] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
      expect(stillPendingOnGateway!.elevenlabsMcpLastStatus).toBe("pending");

      // 3. Когда на Antidebot уже connected и pending старше PENDING_STALE_MS — восстанавливается в connected
      fake.profiles.get(profileId)!.mcpStatus = "connected";
      clock.advance(PENDING_STALE_MS);
      await runMcpKeepalivePass({ ...deps, keySets: registry });
      const [recovered] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
      expect(recovered!.elevenlabsMcpLastStatus).toBe("connected");
      expect((await registry.access(keySet.id))?.elevenlabs).toBeDefined();
      expect(events.length).toBeGreaterThanOrEqual(1);
    } finally {
      unsubscribe();
    }
  });

  it("Audit10 F4 & F6: при 502/сетевой ошибке mcpRotateToken набор остаётся в pending (при 400 откатывается), а notifyKeySetUsers внутри advisory lock использует lockedDb", async () => {
    const { db, config, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP F4 F6", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.74:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    const registry = createKeySetRegistry({ config: { ...config, imageProvider: "elevenlabs" }, db });
    const origFetch = globalThis.fetch;

    // 1. 400 (однозначный отказ до ротации) откатывает статус в connected И не дергает deps.db.select под advisory lock
    let afterMcpStatus = false;
    let depsDbSelectUnderLock = 0;
    const origSelect = db.select.bind(db);
    const selectSpy = vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
      if (afterMcpStatus) depsDbSelectUnderLock += 1;
      return origSelect(...args);
    }) as typeof db.select);
    const fetch400 = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/status`)) {
        afterMcpStatus = true;
      }
      if (url.includes(`/api/profiles/${profileId}/mcp/token/rotate`)) {
        return new Response(JSON.stringify({ detail: "bad request" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    });
    try {
      const res400 = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
      expect(res400.status).toBe(422);
      expect(afterMcpStatus).toBe(true);
      expect(depsDbSelectUnderLock).toBe(0);
    } finally {
      fetch400.mockRestore();
      selectSpy.mockRestore();
    }
    const [after400] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(after400!.elevenlabsMcpLastStatus).toBe("connected");

    // 2. 502 в mcpRotateToken оставляет статус pending (токен мог быть отозван на шлюзе)
    const fetch502 = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/token/rotate`)) {
        return new Response(JSON.stringify({ detail: "bad gateway" }), { status: 502, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    });
    try {
      const res502 = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
      expect(res502.status).toBe(502);
    } finally {
      fetch502.mockRestore();
    }
    const [after502] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(after502!.elevenlabsMcpLastStatus).toBe("pending");
    registry.invalidate(keySet.id);
    expect((await registry.access(keySet.id))?.elevenlabs).toBeUndefined();

    // 3. Сетевой обрыв в mcpRotateToken тоже оставляет статус pending
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "connected" }).where(eq(keySets.id, keySet.id));
    const fetchNetErr = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/token/rotate`)) {
        throw new TypeError("fetch failed");
      }
      return origFetch(input, init);
    });
    try {
      const resNet = await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
      expect(resNet.status).toBe(502);
    } finally {
      fetchNetErr.mockRestore();
    }
    const [afterNet] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterNet!.elevenlabsMcpLastStatus).toBe("pending");
  });

  it("Audit11 F1: mcp/finalize обновляет elevenlabsMcpCheckedAt при pending, а recoverStalePendingMcp не затирает свежий pending при смене checkedAt во время mcpStatus", async () => {
    const { db, clock, fake, deps, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP A11 F1", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.81:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // 1. Ставим elevenlabsMcpCheckedAt 2 часа назад, запускаем mcp/finalize { force: true } с паузой в rotate →
    //    checkedAt обновляется на now, и runMcpKeepalivePass сразу после этого НЕ снимает pending!
    const twoHoursAgo = new Date(clock.now().getTime() - 2 * 60 * 60_000);
    await db.update(keySets).set({ elevenlabsMcpCheckedAt: twoHoursAgo, updatedAt: twoHoursAgo }).where(eq(keySets.id, keySet.id));

    let rotateStarted!: () => void;
    let releaseRotate!: () => void;
    const rotateStartedPromise = new Promise<void>((r) => (rotateStarted = r));
    fake.setOnRotateToken(async () => {
      rotateStarted();
      await new Promise<void>((r) => (releaseRotate = r));
    });

    const finalizePromise = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, { force: true });
    await rotateStartedPromise;

    const [midRow] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(midRow!.elevenlabsMcpLastStatus).toBe("pending");
    expect(midRow!.elevenlabsMcpCheckedAt?.getTime()).toBe(clock.now().getTime());

    await runMcpKeepalivePass(deps, { pingGapMinMs: 0, pingGapMaxMs: 0 });
    const [afterKeepaliveMid] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterKeepaliveMid!.elevenlabsMcpLastStatus).toBe("pending");

    releaseRotate();
    fake.setOnRotateToken(undefined);
    expect((await finalizePromise).status).toBe(200);

    // 2. Если за время сетевого mcpStatus в recoverStalePendingMcp изменился elevenlabsMcpCheckedAt, UPDATE не перезаписывает свежий pending
    await db.update(keySets)
      .set({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: twoHoursAgo, updatedAt: twoHoursAgo })
      .where(eq(keySets.id, keySet.id));

    let statusStarted!: () => void;
    let releaseStatus!: () => void;
    let slowedOnce = false;
    const statusStartedPromise = new Promise<void>((r) => (statusStarted = r));
    const origFetch = globalThis.fetch;
    const slowStatusFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!slowedOnce && url.startsWith(fake.baseUrl) && url.includes(`/api/profiles/${profileId}/mcp/status`)) {
        slowedOnce = true;
        statusStarted();
        await new Promise<void>((r) => (releaseStatus = r));
      }
      return origFetch(input, init);
    };

    const passPromise = runMcpKeepalivePass(deps, { fetch: slowStatusFetch, pingGapMinMs: 0, pingGapMaxMs: 0 });
    await statusStartedPromise;

    // Пока летит mcpStatus, начинается новая попытка (обновляется checkedAt)
    const freshCheckedAt = clock.now();
    await db.update(keySets)
      .set({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: freshCheckedAt, updatedAt: freshCheckedAt })
      .where(eq(keySets.id, keySet.id));

    releaseStatus();
    await passPromise;

    const [afterRace] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterRace!.elevenlabsMcpLastStatus).toBe("pending");
    expect(afterRace!.elevenlabsMcpCheckedAt?.getTime()).toBe(freshCheckedAt.getTime());
  });

  it("Audit11 F3+F4+F5: сериализация mcp/connect и mcp/finalize, безопасный откат в mcp/connect (502/сеть оставляет pending, 409/400 откатывает)", async () => {
    const { db, clock, fake, send } = await setupWithFakeAntidebot({ clockStart: new Date("2026-11-15T12:00:00Z") });
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP A11 F345", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.82:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    const oldToken = fake.profiles.get(profileId)!.gatewayToken;
    const origFetch = globalThis.fetch;

    // 1. Параллельный mcp/finalize во время mcp/connect ждёт его завершения и не подтверждает старую OAuth-сессию
    let connectInFlight!: () => void;
    let releaseConnect!: () => void;
    const connectInFlightPromise = new Promise<void>((r) => (connectInFlight = r));
    const spySerial = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        connectInFlight();
        await new Promise<void>((r) => (releaseConnect = r));
      }
      return origFetch(input, init);
    });
    try {
      const connectP = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      await connectInFlightPromise;
      const finalizeP = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {});
      // Даём finalize время дойти до advisory lock
      await new Promise((r) => setTimeout(r, 30));
      releaseConnect();

      const [cRes, fRes] = await Promise.all([connectP, finalizeP]);
      expect(cRes.status).toBe(200);
      expect(fRes.status).toBe(200);
      expect(await fRes.json()).toMatchObject({ status: "pending", connectedInApp: false });
    } finally {
      spySerial.mockRestore();
    }
    expect(fake.profiles.get(profileId)!.gatewayToken).toBe(oldToken);
    const [afterSerial] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterSerial!.elevenlabsMcpLastStatus).toBe("pending");

    // Возвращаем в connected для проверки параллельных mcp/connect и откатов
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // 2. Параллельные mcp/connect сериализуются: первый падает с 409 и откатывает, второй проходит и оставляет pending
    let firstConnectEntered!: () => void;
    let releaseFirstConnect!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => (firstConnectEntered = r));
    let connectCallNo = 0;
    const spyParallelConnect = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        connectCallNo += 1;
        if (connectCallNo === 1) {
          firstConnectEntered();
          await new Promise<void>((r) => (releaseFirstConnect = r));
          return new Response(JSON.stringify({ detail: "callback_port_in_use" }), { status: 409, headers: { "content-type": "application/json" } });
        }
      }
      return origFetch(input, init);
    });
    try {
      const p1 = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      await firstEnteredPromise;
      clock.advance(1_000);
      const p2 = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {});
      await new Promise((r) => setTimeout(r, 30));
      releaseFirstConnect();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(409);
      expect(r2.status).toBe(200);
    } finally {
      spyParallelConnect.mockRestore();
    }
    const [afterParallelConnect] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterParallelConnect!.elevenlabsMcpLastStatus).toBe("pending");

    // 3. 502 и сетевой обрыв на client.mcpConnect оставляют pending, а 409/400 откатывают в connected
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // 3a. 502 на mcpConnect → оставляет pending
    const spy502 = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        return new Response(JSON.stringify({ detail: "bad gateway" }), { status: 502, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    });
    try {
      expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(502);
    } finally {
      spy502.mockRestore();
    }
    expect((await db.select().from(keySets).where(eq(keySets.id, keySet.id)))[0]!.elevenlabsMcpLastStatus).toBe("pending");

    // 3b. Сетевой обрыв на mcpConnect → оставляет pending
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "connected" }).where(eq(keySets.id, keySet.id));
    const spyNet = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        throw new TypeError("fetch failed");
      }
      return origFetch(input, init);
    });
    try {
      expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(502);
    } finally {
      spyNet.mockRestore();
    }
    expect((await db.select().from(keySets).where(eq(keySets.id, keySet.id)))[0]!.elevenlabsMcpLastStatus).toBe("pending");

    // 3c. 409 на mcpConnect → откатывает в connected
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "connected" }).where(eq(keySets.id, keySet.id));
    const spy409 = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/mcp/connect`)) {
        return new Response(JSON.stringify({ detail: "busy" }), { status: 409, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    });
    try {
      expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(409);
    } finally {
      spy409.mockRestore();
    }
    expect((await db.select().from(keySets).where(eq(keySets.id, keySet.id)))[0]!.elevenlabsMcpLastStatus).toBe("connected");
  });

  it("Audit11 F6: check-proxy, стартовавший на pending и завершившийся после восстановления connected с тем же токеном, оставляет connected", async () => {
    const { db, fake, send } = await setupWithFakeAntidebot();
    const { keySet } = await (await send("POST", "/api/admin/key-sets", { name: "MCP A11 F6", elevenlabsMode: "mcp" })).json();
    const { keySet: withProf } = await (
      await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/profile`, { proxy: "203.0.113.83:8080:u:p", protocol: "http" })
    ).json();
    const profileId = withProf.elevenlabsMcpProfileId as string;

    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/connect`, {})).status).toBe(200);
    fake.profiles.get(profileId)!.mcpStatus = "connected";
    expect((await send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/mcp/finalize`, {})).status).toBe(200);

    // Набор в pending с тем же токеном
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "pending" }).where(eq(keySets.id, keySet.id));

    let proxyStarted!: () => void;
    let releaseProxy!: () => void;
    const proxyStartedPromise = new Promise<void>((r) => (proxyStarted = r));
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/api/profiles/${profileId}/check-proxy`)) {
        proxyStarted();
        await new Promise<void>((r) => (releaseProxy = r));
      }
      return origFetch(input, init);
    });
    try {
      const slowProxyP = send("POST", `/api/admin/key-sets/${keySet.id}/antidebot/check-proxy`, {});
      await proxyStartedPromise;

      // Пока check-proxy в полёте, фоновый keepalive восстанавливает connected с тем же токеном
      await db.update(keySets).set({ elevenlabsMcpLastStatus: "connected" }).where(eq(keySets.id, keySet.id));

      releaseProxy();
      const slowProxyRes = await slowProxyP;
      expect(slowProxyRes.status).toBe(200);
    } finally {
      fetchSpy.mockRestore();
    }

    const [afterProxy] = await db.select().from(keySets).where(eq(keySets.id, keySet.id));
    expect(afterProxy!.elevenlabsMcpLastStatus).toBe("connected");
  });
});
