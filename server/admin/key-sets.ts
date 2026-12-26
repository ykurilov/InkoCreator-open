// Админские маршруты наборов ключей, Antidebot MCP и настроек цен.
import { and, asc, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { v5 as uuidv5 } from "uuid";
import {
  antidebotBrowserStartBodySchema, antidebotMcpFinalizeBodySchema, antidebotProfileBodySchema,
  createKeySetBodySchema, elevenLabsOverridesBodySchema, splitCreditsBodySchema,
  updateKeySetBodySchema, updatePricingBodySchema,
  type AdminKeySet, type AdminPricing, type AntidebotBrowserStartResponse, type AntidebotBrowserStopResponse,
  type AntidebotCheckProxyResponse, type AntidebotMcpConnectResponse, type AntidebotMcpDisconnectResponse,
  type AntidebotMcpStatusResponse, type AntidebotProfileResponse, type DeleteKeySetResponse,
  type ElevenLabsPricingResponse, type KeyCheckResponse, type KeySetBoundUser, type KeySetsResponse,
  type SplitCreditsGrantItem, type SplitCreditsResponse,
} from "@shared/api/key-sets";
import {
  AntidebotError, createAntidebotClient, extractAntidebotBaseUrl, extractProxySecrets,
  hasRunningKeySetWorks, isProxyCheckOk, parseProxyInput, ProxyFormatError, sanitizeSecretText,
  type AntidebotMcpStatusResult,
} from "../antidebot/index.ts";
import * as credits from "../credits/index.ts";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import { creditOperations, generations, keySets, providerTasks, users } from "../db/schema.ts";
import { isForeignKeyViolation } from "../db/violations.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { logWarning } from "../error-log/index.ts";
import { HttpError, invalid, notFound } from "../http/errors.ts";
import { readJson } from "../http/read-json.ts";
import { withKeySetAdvisoryLock } from "../key-sets/advisory-lock.ts";
import { keySetsOf } from "../key-sets/registry.ts";
import { cipherOf, insertKeySet, keySetFields, keySetRow, keySetRows, lockKeySet, publicKeySet, readableKey, sealMcpToken, type KeySetRow } from "../key-sets/repo.ts";
import { clearKeySetProviderMedia } from "../references/resolve.ts";
import { loadServiceSettings, updateServiceSettings } from "../service-settings/index.ts";
import { ANTIDEBOT_VNC_UI_PATH } from "./antidebot-vnc.ts";
import { notifyAllUsers, notifyKeySetUsers } from "./catalog-events.ts";
import { idParam, lotsByUser } from "./users-list.ts";

const DEFAULT_ELEVENLABS_SIGNUP_URL = "https://elevenlabs.io/app/sign-up";
const SPLIT_CREDITS_NAMESPACE = "b3b7c87e-9c44-4d6f-9b8e-3f4a6b5c2d1e";
const DAYS_30_MS = 30 * 24 * 60 * 60 * 1000;
const MCP_CLEAR_FIELDS = {
  elevenlabsMcpToken: null, elevenlabsMcpUrl: null, elevenlabsMcpConnectedAt: null,
  elevenlabsMcpLastStatus: "disconnected" as const, elevenlabsMcpLastError: null,
};

const hasUsableMcpToken = (cipher: ReturnType<typeof cipherOf>, row: KeySetRow) => {
  const token = readableKey(cipher, row, "elevenlabsMcpToken");
  return Boolean(row.elevenlabsMcpUrl && token.value && !token.unreadable);
};

async function readOptionalJson(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw invalid([{ path: "", message: "Ожидается JSON" }]); }
}

function requireAntidebot(deps: AppDeps) {
  const cfg = deps.config.antidebot;
  if (!cfg) throw new HttpError(503, "unavailable", "Antidebot не настроен (задайте ANTIDEBOT_BASE_URL и ANTIDEBOT_API_TOKEN)");
  return { config: cfg, client: createAntidebotClient({ baseUrl: cfg.baseUrl, apiToken: cfg.apiToken }) };
}

function assertEditable(row: KeySetRow | undefined | null): KeySetRow {
  if (!row) throw notFound();
  if (row.archivedAt) throw new HttpError(409, "conflict", "Набор в архиве: его уже не меняют");
  return row;
}

function requireProfileId(row: KeySetRow): string {
  if (!row.elevenlabsMcpProfileId) throw new HttpError(409, "conflict", "Сначала создайте профиль Antidebot с прокси");
  return row.elevenlabsMcpProfileId;
}

async function withAntidebot<T>(fn: () => Promise<T>, fallbackMessage: string): Promise<T> {
  try { return await fn(); } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof AntidebotError) {
      throw new HttpError(error.isNetworkError || (error.status !== undefined && error.status >= 500) ? 502 : 422, error.isNetworkError || (error.status !== undefined && error.status >= 500) ? "unavailable" : "invalid", error.message || fallbackMessage);
    }
    throw error;
  }
}

export async function lockBindableKeySet(tx: Tx, id: string, excludeUserId?: string): Promise<void> {
  const [row] = await tx.select({ archivedAt: keySets.archivedAt, maxUsers: keySets.elevenlabsMcpMaxUsers }).from(keySets).where(eq(keySets.id, id)).for("update");
  if (!row) throw new HttpError(404, "not_found", "Набор ключей не найден");
  if (row.archivedAt) throw new HttpError(409, "conflict", "Набор ключей в архиве — выберите другой");
  if (row.maxUsers !== null) {
    const [bound] = await tx.select({ n: count() }).from(users).where(excludeUserId ? and(eq(users.keySetId, id), ne(users.id, excludeUserId)) : eq(users.keySetId, id));
    if ((bound?.n ?? 0) >= row.maxUsers) throw new HttpError(409, "conflict", `К этому MCP-набору можно привязать не больше ${row.maxUsers} пользователей — свободных мест нет`);
  }
}

async function boundUsersByKeySet(deps: AppDeps, keySetIds: string[]): Promise<Map<string, KeySetBoundUser[]>> {
  const result = new Map<string, KeySetBoundUser[]>();
  if (!keySetIds.length) return result;
  const userRows = await deps.db
    .select({ id: users.id, keySetId: users.keySetId, email: users.email, name: users.name, access: users.access, accessUntil: users.accessUntil, balance: users.balance })
    .from(users).where(inArray(users.keySetId, keySetIds)).orderBy(asc(users.id));
  if (!userRows.length) return result;

  const userIds = userRows.map((u) => u.id), since30d = new Date(deps.clock.now().getTime() - DAYS_30_MS);
  const [lotsMap, spendRows] = await Promise.all([
    lotsByUser(deps, userIds),
    deps.db.select({
      userId: creditOperations.userId, keySetId: generations.keySetId,
      spentTotal: sql<number>`greatest(0, -coalesce(sum(${creditOperations.amount}), 0))::int`,
      spentLast30Days: sql<number>`greatest(0, -coalesce(sum(${creditOperations.amount}) filter (where ${creditOperations.createdAt} >= ${since30d}), 0))::int`,
    }).from(creditOperations).innerJoin(generations, eq(creditOperations.generationId, generations.id))
      .where(and(inArray(creditOperations.userId, userIds), inArray(generations.keySetId, keySetIds), inArray(creditOperations.kind, ["charge", "refund"])))
      .groupBy(creditOperations.userId, generations.keySetId),
  ]);

  const spendMap = new Map(spendRows.filter((r): r is typeof r & { keySetId: string } => r.keySetId !== null).map((r) => [`${r.keySetId}:${r.userId}`, r]));
  for (const row of userRows) {
    if (!row.keySetId) continue;
    const lots = lotsMap.get(row.id) ?? { burned: 0, expiring: 0, expiresAt: null };
    const spend = spendMap.get(`${row.keySetId}:${row.id}`);
    const list = result.get(row.keySetId) ?? [];
    list.push({
      id: row.id, email: row.email, name: row.name, access: row.access, accessUntil: row.accessUntil?.toISOString() ?? null,
      balance: row.balance - lots.burned, expiringBalance: lots.expiring, expiringSettleAt: lots.expiring > 0 ? lots.expiresAt : null,
      spentTotal: spend?.spentTotal ?? 0, spentLast30Days: spend?.spentLast30Days ?? 0,
    });
    result.set(row.keySetId, list);
  }
  return result;
}

async function toAdminKeySets(deps: AppDeps, rows: KeySetRow[]): Promise<AdminKeySet[]> {
  if (!rows.length) return [];
  const cipher = cipherOf(deps.config), bySet = await boundUsersByKeySet(deps, rows.map((r) => r.id));
  return rows.map((row) => {
    const boundUsers = bySet.get(row.id) ?? [];
    return { ...publicKeySet(cipher, row), users: boundUsers.length, boundUsers };
  });
}

const oneAdminKeySet = async (deps: AppDeps, row: KeySetRow) => (await toAdminKeySets(deps, [row]))[0]!;
const freshAdminKeySet = async (deps: AppDeps, id: string, fallback: KeySetRow) => oneAdminKeySet(deps, (await keySetRow(deps.db, id)) ?? fallback);

async function mcpStatusResponse(deps: AppDeps, statusRes: AntidebotMcpStatusResult, row: KeySetRow, browserStopped: boolean): Promise<AntidebotMcpStatusResponse> {
  const safeError = sanitizeSecretText(statusRes.last_error);
  return {
    status: statusRes.status, proxyStatus: statusRes.proxy_status ?? null, exitIp: statusRes.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp ?? null,
    lastError: safeError ?? (statusRes.status === "connected" ? null : row.elevenlabsMcpLastError),
    connectedInApp: statusRes.status === "connected" && row.elevenlabsMcpLastStatus === "connected" && hasUsableMcpToken(cipherOf(deps.config), row),
    browserStopped, keySet: await oneAdminKeySet(deps, row),
  };
}

const pricingOf = async (_deps: AppDeps): Promise<AdminPricing> => {
  return { priceMarkup: 1 };
};
const elevenLabsPricingOf = async (deps: AppDeps): Promise<ElevenLabsPricingResponse> => {
  const s = await loadServiceSettings(deps.db);
  return { overrides: s.elevenlabsOverrides, effective: s.elevenlabsPrices };
};

const notPending = or(isNull(keySets.elevenlabsMcpLastStatus), ne(keySets.elevenlabsMcpLastStatus, "pending"));
const tokenMatches = (token: string | null) =>
  token === null ? isNull(keySets.elevenlabsMcpToken) : eq(keySets.elevenlabsMcpToken, token);
const isDefiniteGatewayClientReject = (error: unknown): boolean =>
  error instanceof AntidebotError &&
  !error.isNetworkError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

export const keySetRoutes: ModuleRoutes = (app, deps) => {
  const registry = () => keySetsOf(deps);
  const invalidateAndNotify = async (id: string, db: Db | Tx = deps.db) => { registry().invalidate(id); await notifyKeySetUsers(deps, id, db); };
  const loadMcpProfile = async (c: Context) => {
    const id = idParam(c), antidebot = requireAntidebot(deps);
    const row = assertEditable(await keySetRow(deps.db, id));
    return { id, row, profileId: requireProfileId(row), ...antidebot };
  };

  app.get("/api/admin/key-sets", async (c) =>
    c.json({
      keySets: await toAdminKeySets(deps, await keySetRows(deps.db)),
      antidebot: { configured: Boolean(deps.config.antidebot), vncAvailable: Boolean(deps.config.antidebot?.vncUrl) },
    } satisfies KeySetsResponse),
  );

  app.post("/api/admin/key-sets", async (c) => {
    const body = createKeySetBodySchema.parse(await readJson(c));
    const inserted = await insertKeySet(deps.db, body);
    return c.json({ keySet: await freshAdminKeySet(deps, inserted.id, inserted) }, 201);
  });

  app.patch("/api/admin/key-sets/:id", async (c) => {
    const id = idParam(c), body = updateKeySetBodySchema.parse(await readJson(c));
    const updated = await withTransaction(deps.db, async (tx) => {
      assertEditable(await lockKeySet(tx, id));
      if (body.elevenlabsMcpMaxUsers !== undefined) {
        const [bound] = await tx.select({ n: count() }).from(users).where(eq(users.keySetId, id));
        if ((bound?.n ?? 0) > body.elevenlabsMcpMaxUsers) {
          throw new HttpError(409, "conflict", `К набору уже привязано пользователей: ${bound!.n} — уменьшить лимит до ${body.elevenlabsMcpMaxUsers} нельзя`);
        }
      }
      const [saved] = await tx.update(keySets).set({
        ...keySetFields(body),
        updatedAt: deps.clock.now(),
      }).where(eq(keySets.id, id)).returning();
      return saved!;
    });
    await invalidateAndNotify(id);
    return c.json({ keySet: await oneAdminKeySet(deps, updated) });
  });

  app.post("/api/admin/key-sets/:id/check", async (c) => {
    const id = idParam(c), row = await keySetRow(deps.db, id);
    if (!row) throw notFound();
    const cipher = cipherOf(deps.config);
    const problems: KeyCheckResponse["problems"] = [];
    const mcpToken = readableKey(cipher, row, "elevenlabsMcpToken");
    const addEl = (message: string) => problems.push({ provider: "elevenlabs", message });
    if (!row.elevenlabsMcpProfileId) addEl("профиль Antidebot не создан — укажите прокси и подключите ElevenLabs MCP");
    else if (mcpToken.unreadable) addEl("токен MCP ElevenLabs не читается — нажмите «Восстановить подключение»");
    else if (!mcpToken.value || !row.elevenlabsMcpUrl) addEl("MCP-подключение ElevenLabs не активно — нажмите «Подключить» или «Восстановить подключение»");
    else {
      const baseUrl = extractAntidebotBaseUrl(row.elevenlabsMcpUrl) ?? deps.config.antidebot?.baseUrl;
      if (!baseUrl) addEl("не задан адрес Antidebot — проверить MCP-подключение нельзя");
      else {
        try {
          const st = await createAntidebotClient({ baseUrl }).mcpStatus(row.elevenlabsMcpProfileId, mcpToken.value);
          const safeErr = sanitizeSecretText(st.last_error, [mcpToken.value]);
          const skipStatusUpdate = st.status === "pending";
          const [updated] = await deps.db.update(keySets)
            .set({
              elevenlabsMcpProxyExitIp: st.proxy_exit_ip ?? row.elevenlabsMcpProxyExitIp,
              elevenlabsMcpCheckedAt: deps.clock.now(),
              ...(skipStatusUpdate ? {} : { elevenlabsMcpLastStatus: st.status, elevenlabsMcpLastError: safeErr }),
            })
            .where(and(
              eq(keySets.id, id),
              eq(keySets.elevenlabsMcpProfileId, row.elevenlabsMcpProfileId),
              eq(keySets.elevenlabsMcpToken, row.elevenlabsMcpToken!),
              isNull(keySets.archivedAt),
              notPending,
            ))
            .returning({ id: keySets.id });
          if (updated && !skipStatusUpdate && st.status !== row.elevenlabsMcpLastStatus) await invalidateAndNotify(id);
          if (st.status === "quarantined" || st.proxy_status === "quarantined") addEl(`прокси профиля Antidebot в карантине${safeErr ? ` (${safeErr})` : ""} — замените прокси или проверьте его, затем нажмите «Восстановить подключение»`);
          else if (st.status !== "connected") addEl(`MCP-подключение ElevenLabs не активно (статус: ${st.status}${safeErr ? `, ${safeErr}` : ""}) — нажмите «Восстановить подключение»`);
        } catch (error) {
          const safe = sanitizeSecretText(error instanceof Error ? error.message : String(error), [mcpToken.value]);
          addEl(`не удалось проверить MCP-подключение через Antidebot${safe ? ` (${safe})` : ""} — попробуйте позже или нажмите «Восстановить подключение»`);
        }
      }
    }
    return c.json({ ok: !problems.length, problems } satisfies KeyCheckResponse);
  });

  app.post("/api/admin/key-sets/:id/antidebot/profile", async (c) => {
    const id = idParam(c), { client } = requireAntidebot(deps);
    const row = assertEditable(await keySetRow(deps.db, id));
    const initialProfileId = row.elevenlabsMcpProfileId;
    const initialToken = row.elevenlabsMcpToken;
    const initialLastStatus = row.elevenlabsMcpLastStatus;
    const initialCheckedAt = row.elevenlabsMcpCheckedAt?.getTime() ?? null;
    const body = antidebotProfileBodySchema.parse(await readJson(c));
    let candidates: string[];
    try { candidates = parseProxyInput(body.proxy, body.protocol); } catch (error) {
      if (error instanceof ProxyFormatError) throw invalid([{ path: "proxy", message: error.message }]);
      throw error;
    }
    const busyMsg = "У набора есть генерации в работе — сменить профиль Antidebot можно, когда они закончатся";
    if (await hasRunningKeySetWorks(deps.db, id, deps.clock.now())) throw new HttpError(409, "conflict", busyMsg);

    let selectedId: string | null = null, selectedCheck: { status: string; exit_ip?: string | null; country?: string | null } | null = null;
    let lastError = "прокси не прошёл проверку";
    for (const candidate of candidates) {
      let createdId: string | null = null;
      const secrets = [...extractProxySecrets(body.proxy), ...extractProxySecrets(candidate)];
      try {
        const created = await client.createProfile({ name: `${row.name} (${id.slice(0, 8)})`, proxy: candidate, platform_os: "linux", keep_open: false });
        createdId = created.id;
        const check = await client.checkProxy(created.id);
        if (isProxyCheckOk(check)) { selectedId = created.id; selectedCheck = check; break; }
        lastError = sanitizeSecretText(check.error ?? `статус прокси: ${check.status}`, secrets) ?? "прокси не прошёл проверку";
        await client.deleteProfile(created.id).catch(() => {});
      } catch (error) {
        if (createdId) await client.deleteProfile(createdId).catch(() => {});
        if (error instanceof AntidebotError && error.isNetworkError) throw new HttpError(502, "unavailable", error.message);
        lastError = sanitizeSecretText(error instanceof Error ? error.message : String(error), secrets) ?? "прокси не прошёл проверку";
      }
    }
    if (!selectedId || !selectedCheck) throw new HttpError(422, "invalid", `Прокси не прошёл проверку в Antidebot: ${lastError}`);

    let updated: KeySetRow;
    let replacedProfileId: string | null = null;
    try {
      const txRes = await withKeySetAdvisoryLock(deps.db, "inko_mcp_finalize", id, (lockedDb) =>
        withTransaction(lockedDb, async (tx) => {
          const locked = assertEditable(await lockKeySet(tx, id));
          const lockedCheckedAt = locked.elevenlabsMcpCheckedAt?.getTime() ?? null;
          if (
            locked.elevenlabsMcpProfileId !== initialProfileId ||
            locked.elevenlabsMcpToken !== initialToken ||
            (locked.elevenlabsMcpLastStatus === "pending" &&
              (initialLastStatus !== "pending" || lockedCheckedAt !== initialCheckedAt))
          ) {
            throw new HttpError(409, "conflict", "Профиль Antidebot уже изменился — обновите страницу");
          }
          const now = deps.clock.now();
          if (await hasRunningKeySetWorks(tx, id, now)) throw new HttpError(409, "conflict", busyMsg);
          await clearKeySetProviderMedia(tx, id, "elevenlabs");
          const [saved] = await tx.update(keySets).set({
            ...MCP_CLEAR_FIELDS, elevenlabsMode: "mcp", elevenlabsMcpProfileId: selectedId,
            elevenlabsMcpProxyExitIp: selectedCheck.exit_ip ?? null, elevenlabsMcpProxyCountry: selectedCheck.country ?? null,
            elevenlabsMcpCheckedAt: now, updatedAt: now,
          }).where(eq(keySets.id, id)).returning();
          return { saved: saved!, replacedProfileId: locked.elevenlabsMcpProfileId };
        }),
      );
      updated = txRes.saved;
      replacedProfileId = txRes.replacedProfileId;
    } catch (error) { await client.deleteProfile(selectedId).catch(() => {}); throw error; }

    if (replacedProfileId && replacedProfileId !== selectedId) {
      const oldProfileId = replacedProfileId;
      await client.mcpDisconnect(oldProfileId).catch((error) => {
        logWarning("antidebot.old_profile_disconnect_failed", error instanceof Error ? error.message : String(error), { module: "admin/key-sets", details: { keySetId: id, profileId: oldProfileId } });
      });
      await client.deleteProfile(oldProfileId).catch((error) => {
        logWarning("antidebot.old_profile_delete_failed", error instanceof Error ? error.message : String(error), { module: "admin/key-sets", details: { keySetId: id, profileId: oldProfileId } });
      });
    }
    await invalidateAndNotify(id);
    return c.json({ keySet: await oneAdminKeySet(deps, updated), proxyStatus: selectedCheck.status, exitIp: selectedCheck.exit_ip ?? null, country: selectedCheck.country ?? null } satisfies AntidebotProfileResponse);
  });

  app.post("/api/admin/key-sets/:id/antidebot/check-proxy", async (c) => {
    const { id, row, profileId, client } = await loadMcpProfile(c);
    const check = await withAntidebot(() => client.checkProxy(profileId), "Не удалось проверить прокси в Antidebot");
    const ok = isProxyCheckOk(check);
    let nextError = ok ? null : sanitizeSecretText(check.error ?? `прокси: ${check.status}`);
    let nextStatus = row.elevenlabsMcpLastStatus ?? "disconnected";
    if (check.status === "quarantined") nextStatus = "quarantined";
    else if (!ok) nextStatus = "error";
    else if (row.elevenlabsMcpLastStatus === "quarantined" || row.elevenlabsMcpLastStatus === "error") {
      const usableToken = hasUsableMcpToken(cipherOf(deps.config), row);
      try {
        const mcpRes = await client.mcpStatus(profileId);
        nextStatus = mcpRes.status === "connected" ? (usableToken ? "connected" : "disconnected") : mcpRes.status;
        if (!["connected", "pending", "disconnected"].includes(mcpRes.status)) nextError = sanitizeSecretText(mcpRes.last_error);
      } catch { nextStatus = usableToken ? "connected" : "disconnected"; }
    }
    const now = deps.clock.now();
    const skipStatusUpdate = row.elevenlabsMcpLastStatus === "pending" || nextStatus === "pending";
    const [updated] = await deps.db.update(keySets).set({
      elevenlabsMcpProxyExitIp: check.exit_ip ?? row.elevenlabsMcpProxyExitIp,
      elevenlabsMcpProxyCountry: check.country ?? row.elevenlabsMcpProxyCountry,
      ...(skipStatusUpdate ? {} : { elevenlabsMcpLastStatus: nextStatus, elevenlabsMcpLastError: nextError, elevenlabsMcpCheckedAt: now }),
      updatedAt: now,
    }).where(and(
      eq(keySets.id, id),
      eq(keySets.elevenlabsMcpProfileId, profileId),
      tokenMatches(row.elevenlabsMcpToken),
      isNull(keySets.archivedAt),
      notPending,
    )).returning();
    if (updated && !skipStatusUpdate && updated.elevenlabsMcpLastStatus !== row.elevenlabsMcpLastStatus) await invalidateAndNotify(id);
    return c.json({
      ok, proxyStatus: check.status, exitIp: check.exit_ip ?? null, country: check.country ?? null, error: nextError,
      keySet: updated ? await oneAdminKeySet(deps, updated) : await freshAdminKeySet(deps, id, row),
    } satisfies AntidebotCheckProxyResponse);
  });

  app.post("/api/admin/key-sets/:id/antidebot/browser/start", async (c) => {
    const { profileId, client } = await loadMcpProfile(c);
    const body = antidebotBrowserStartBodySchema.parse(await readOptionalJson(c));
    const url = body.openUrl ?? DEFAULT_ELEVENLABS_SIGNUP_URL;
    await withAntidebot(async () => {
      const profile = await client.getProfile(profileId);
      if (profile.running === true || profile.status === "running") { if (body.forceOpenUrl) await client.openUrl(profileId, { url, new_tab: true }); }
      else await client.startProfile(profileId, { headless: false, sync_geoip: true, open_url: url });
    }, "Не удалось запустить браузер профиля Antidebot");
    return c.json({ running: true, vncPath: ANTIDEBOT_VNC_UI_PATH } satisfies AntidebotBrowserStartResponse);
  });

  app.post("/api/admin/key-sets/:id/antidebot/browser/stop", async (c) => {
    const { profileId, client } = await loadMcpProfile(c);
    await withAntidebot(() => client.stopProfile(profileId), "Не удалось остановить браузер профиля Antidebot");
    return c.json({ running: false } satisfies AntidebotBrowserStopResponse);
  });

  app.post("/api/admin/key-sets/:id/antidebot/mcp/connect", async (c) => {
    const { id, profileId, config: antidebotCfg, client } = await loadMcpProfile(c);
    const cipher = cipherOf(deps.config);
    const { res, updated, pendingRow } = await withKeySetAdvisoryLock(deps.db, "inko_mcp_finalize", id, async (lockedDb) => {
      const pre = await withTransaction(lockedDb, async (tx) => {
        const locked = assertEditable(await lockKeySet(tx, id));
        if (locked.elevenlabsMcpProfileId !== profileId) {
          throw new HttpError(409, "conflict", "Профиль Antidebot изменился — обновите страницу");
        }
        if (hasUsableMcpToken(cipher, locked) && (await hasRunningKeySetWorks(tx, id, deps.clock.now()))) {
          throw new HttpError(409, "conflict", "У набора есть генерации в работе — переподключить MCP можно, когда они закончатся");
        }
        const now = deps.clock.now();
        const [savedPending] = await tx.update(keySets)
          .set({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpLastError: null, elevenlabsMcpCheckedAt: now, updatedAt: now })
          .where(eq(keySets.id, id))
          .returning();
        return {
          pendingRow: savedPending!,
          preCheckedAt: now,
          preLastStatus: locked.elevenlabsMcpLastStatus,
          preLastError: locked.elevenlabsMcpLastError,
          preToken: locked.elevenlabsMcpToken,
          changedStatus: locked.elevenlabsMcpLastStatus !== "pending",
        };
      });
      await invalidateAndNotify(id, lockedDb);

      let mcpConnectCalled = false;
      let safeToRestore = false;
      let connectRes: Awaited<ReturnType<typeof client.mcpConnect>>;
      try {
        connectRes = await withAntidebot(async () => {
          try {
            const profile = await client.getProfile(profileId);
            if (!(profile.running === true || profile.status === "running")) await client.startProfile(profileId, { headless: false, sync_geoip: true });
            mcpConnectCalled = true;
            return await client.mcpConnect(profileId, { mcp_url: antidebotCfg.mcpUrl, open_in_browser: true, client_id: antidebotCfg.oauthClientId });
          } catch (error) {
            safeToRestore = !mcpConnectCalled || isDefiniteGatewayClientReject(error);
            if (error instanceof AntidebotError && error.status === 409) throw new HttpError(409, "conflict", "Сейчас уже идёт подключение другого профиля. Завершите его или повторите через минуту");
            throw error;
          }
        }, "Не удалось запустить подключение ElevenLabs MCP");
      } catch (error) {
        if (safeToRestore && pre.changedStatus) {
          try {
            const [restored] = await lockedDb.update(keySets)
              .set({ elevenlabsMcpLastStatus: pre.preLastStatus, elevenlabsMcpLastError: pre.preLastError, updatedAt: deps.clock.now() })
              .where(and(
                eq(keySets.id, id),
                eq(keySets.elevenlabsMcpProfileId, profileId),
                tokenMatches(pre.preToken),
                eq(keySets.elevenlabsMcpLastStatus, "pending"),
                eq(keySets.elevenlabsMcpCheckedAt, pre.preCheckedAt),
                isNull(keySets.archivedAt),
              ))
              .returning({ id: keySets.id });
            if (restored) await invalidateAndNotify(id, lockedDb);
          } catch (restoreErr) {
            logWarning("antidebot.mcp_connect_restore_status_failed", restoreErr instanceof Error ? restoreErr.message : String(restoreErr), {
              module: "admin/key-sets",
              details: { keySetId: id, profileId },
            });
          }
        }
        throw error;
      }

      const now = deps.clock.now();
      const [afterConnect] = await lockedDb.update(keySets)
        .set({ elevenlabsMcpCheckedAt: now, updatedAt: now })
        .where(and(
          eq(keySets.id, id),
          eq(keySets.elevenlabsMcpProfileId, profileId),
          tokenMatches(pre.preToken),
          eq(keySets.elevenlabsMcpLastStatus, "pending"),
          eq(keySets.elevenlabsMcpCheckedAt, pre.preCheckedAt),
          isNull(keySets.archivedAt),
        ))
        .returning();
      return { res: connectRes, updated: afterConnect, pendingRow: pre.pendingRow };
    });

    return c.json({
      status: res.status, authorizeUrl: res.authorize_url ?? null, expiresAt: res.expires_at ?? null,
      openedInBrowser: Boolean(res.opened_in_browser), vncPath: ANTIDEBOT_VNC_UI_PATH,
      keySet: updated ? await oneAdminKeySet(deps, updated) : await freshAdminKeySet(deps, id, pendingRow),
    } satisfies AntidebotMcpConnectResponse);
  });

  app.get("/api/admin/key-sets/:id/antidebot/mcp/status", async (c) => {
    const { row, profileId, client } = await loadMcpProfile(c);
    return c.json(await mcpStatusResponse(deps, await withAntidebot(() => client.mcpStatus(profileId), "Не удалось получить статус MCP в Antidebot"), row, false));
  });

  app.post("/api/admin/key-sets/:id/antidebot/mcp/finalize", async (c) => {
    const { id, row: initialRow, profileId, client } = await loadMcpProfile(c);
    const force = Boolean(antidebotMcpFinalizeBodySchema.parse(await readOptionalJson(c)).force);
    const cipher = cipherOf(deps.config);
    const busyMsg = "У набора есть генерации в работе — перевыпустить токен можно, когда они закончатся";

    const { statusRes, saved: updated, browserStopped } = await withKeySetAdvisoryLock(deps.db, "inko_mcp_finalize", id, async (lockedDb) => {
      const statusRes = await withAntidebot(() => client.mcpStatus(profileId), "Не удалось получить статус MCP в Antidebot");
      if (statusRes.status !== "connected") {
        return { statusRes, saved: (await keySetRow(lockedDb, id)) ?? initialRow, browserStopped: false };
      }

      const pre = await withTransaction(lockedDb, async (tx) => {
        const current = assertEditable(await lockKeySet(tx, id));
        if (current.elevenlabsMcpProfileId !== profileId) return { rotate: false as const, saved: current };
        const hadUsableToken = hasUsableMcpToken(cipher, current);
        const canFinalizeWithoutForce =
          current.elevenlabsMcpLastStatus === "pending" ||
          (!hadUsableToken && current.elevenlabsMcpLastStatus === "error");
        if (!force && !canFinalizeWithoutForce) {
          return { rotate: false as const, saved: current };
        }
        if ((force || hadUsableToken) && (await hasRunningKeySetWorks(tx, id, deps.clock.now()))) {
          throw new HttpError(409, "conflict", busyMsg);
        }
        let markedPending = false;
        if (hadUsableToken && current.elevenlabsMcpToken !== null && current.elevenlabsMcpLastStatus !== "pending") {
          const pendingNow = deps.clock.now();
          await tx.update(keySets)
            .set({ elevenlabsMcpLastStatus: "pending", elevenlabsMcpCheckedAt: pendingNow, updatedAt: pendingNow })
            .where(eq(keySets.id, id));
          markedPending = true;
        }
        return {
          rotate: true as const,
          token: current.elevenlabsMcpToken,
          lastStatus: current.elevenlabsMcpLastStatus,
          markedPending,
        };
      });
      if (!pre.rotate) return { statusRes, saved: pre.saved, browserStopped: false };
      if (pre.markedPending) await invalidateAndNotify(id, lockedDb);

      const rotated = await withAntidebot(async () => {
        try {
          return await client.mcpRotateToken(profileId);
        } catch (error) {
          if (isDefiniteGatewayClientReject(error) && pre.markedPending && pre.token !== null) {
            try {
              const [restored] = await lockedDb.update(keySets)
                .set({ elevenlabsMcpLastStatus: pre.lastStatus, updatedAt: deps.clock.now() })
                .where(and(
                  eq(keySets.id, id),
                  eq(keySets.elevenlabsMcpProfileId, profileId),
                  eq(keySets.elevenlabsMcpToken, pre.token),
                  eq(keySets.elevenlabsMcpLastStatus, "pending"),
                  isNull(keySets.archivedAt),
                ))
                .returning({ id: keySets.id });
              if (restored) await invalidateAndNotify(id, lockedDb);
            } catch (restoreErr) {
              logWarning("antidebot.mcp_restore_status_failed", restoreErr instanceof Error ? restoreErr.message : String(restoreErr), {
                module: "admin/key-sets",
                details: { keySetId: id, profileId },
              });
            }
          }
          throw error;
        }
      }, "Не удалось выпустить gateway_token MCP в Antidebot");

      const done = await withTransaction(lockedDb, async (tx) => {
        const locked = await lockKeySet(tx, id);
        if (!locked) throw notFound();
        const disconnectedInMeantime = locked.elevenlabsMcpLastStatus === "disconnected" && pre.lastStatus !== "disconnected";
        if (
          locked.archivedAt ||
          locked.elevenlabsMcpProfileId !== profileId ||
          locked.elevenlabsMcpToken !== pre.token ||
          disconnectedInMeantime
        ) {
          return { saved: locked, applied: false };
        }

        const now = deps.clock.now();
        await clearKeySetProviderMedia(tx, id, "elevenlabs");
        const [nextRow] = await tx.update(keySets).set({
          elevenlabsMcpToken: sealMcpToken(cipher, id, rotated.gateway_token), elevenlabsMcpUrl: client.mcpEndpointUrl(profileId),
          elevenlabsMcpConnectedAt: now, elevenlabsMcpLastStatus: "connected", elevenlabsMcpLastError: null,
          elevenlabsMcpProxyExitIp: statusRes.proxy_exit_ip ?? locked.elevenlabsMcpProxyExitIp, elevenlabsMcpCheckedAt: now, updatedAt: now,
        }).where(eq(keySets.id, id)).returning();
        return { saved: nextRow!, applied: true };
      });
      let browserStopped = false;
      if (done.applied) {
        await invalidateAndNotify(id, lockedDb);
        browserStopped = await client.stopProfile(profileId).then(() => true, () => false);
      }
      return { statusRes, saved: done.saved, browserStopped };
    });

    return c.json(await mcpStatusResponse(deps, statusRes, updated, browserStopped));
  });

  app.post("/api/admin/key-sets/:id/antidebot/mcp/disconnect", async (c) => {
    const id = idParam(c), { client } = requireAntidebot(deps);
    const updated = await withKeySetAdvisoryLock(deps.db, "inko_mcp_finalize", id, async (lockedDb) => {
      const { saved, profileId } = await withTransaction(lockedDb, async (tx) => {
        const locked = assertEditable(await lockKeySet(tx, id)), lockedProfileId = requireProfileId(locked), now = deps.clock.now();
        if (await hasRunningKeySetWorks(tx, id, now)) throw new HttpError(409, "conflict", "У набора есть генерации в работе — отключить MCP можно, когда они закончатся");
        await clearKeySetProviderMedia(tx, id, "elevenlabs");
        const [cleared] = await tx.update(keySets).set({ ...MCP_CLEAR_FIELDS, elevenlabsMcpCheckedAt: now, updatedAt: now }).where(eq(keySets.id, id)).returning();
        return { saved: cleared!, profileId: lockedProfileId };
      });
      await invalidateAndNotify(id, lockedDb);
      await withAntidebot(() => client.mcpDisconnect(profileId), "Не удалось отключить MCP в Antidebot");
      return saved;
    });
    return c.json({ disconnected: true, keySet: await oneAdminKeySet(deps, updated) } satisfies AntidebotMcpDisconnectResponse);
  });

  app.post("/api/admin/key-sets/:id/split-credits", async (c) => {
    const id = idParam(c), body = splitCreditsBodySchema.parse(await readJson(c));
    const grants = await withTransaction(deps.db, async (tx) => {
      const locked = await lockKeySet(tx, id);
      if (!locked) throw notFound();
      if (locked.archivedAt) throw new HttpError(409, "conflict", "Набор в архиве: начисление невозможно");
      const bound = await tx.select({ id: users.id, email: users.email }).from(users).where(eq(users.keySetId, id)).orderBy(asc(users.id)).for("no key update");
      if (bound.length !== 2) throw new HttpError(409, "conflict", `Деление лимита поровну доступно, когда к набору привязано ровно 2 пользователя (сейчас: ${bound.length})`);
      if (body.expectedUserIds) {
        const expected = new Set(body.expectedUserIds);
        if (expected.size !== bound.length || !bound.every((m) => expected.has(m.id))) throw new HttpError(409, "conflict", "Состав привязанных пользователей изменился — обновите страницу и проверьте получателей");
      }
      const first = Math.floor(body.totalCredits / 2), amounts = [first, body.totalCredits - first] as const;
      const items: SplitCreditsGrantItem[] = [];
      for (let i = 0; i < 2; i++) {
        const m = bound[i]!;
        const g = await credits.grantInTx(deps, tx, {
          userId: m.id, amount: amounts[i]!, actorId: c.var.user.id, reason: body.reason ?? null,
          clientId: uuidv5(`${body.clientId}:${i + 1}`, SPLIT_CREDITS_NAMESPACE), expiresAt: body.expiresAt ?? null,
        });
        items.push({ userId: m.id, email: m.email, amount: amounts[i]!, balance: g.balance, operationId: g.operation.id, ...(g.repeated ? { repeated: true } : {}) });
      }
      return items;
    });
    return c.json({ keySet: await oneAdminKeySet(deps, (await keySetRow(deps.db, id))!), grants } satisfies SplitCreditsResponse);
  });

  app.delete("/api/admin/key-sets/:id", async (c) => {
    const id = idParam(c), busy = () => new HttpError(409, "conflict", "К набору привязаны клиенты — сначала переведите их на другой набор");
    let result: DeleteKeySetResponse, mcpProfileId: string | null = null, shouldCleanupMcp = false;
    try {
      result = await withTransaction(deps.db, async (tx) => {
        const row = await lockKeySet(tx, id);
        if (!row) throw notFound();
        const [[bound], [used], [tasks]] = await Promise.all([
          tx.select({ n: count() }).from(users).where(eq(users.keySetId, id)),
          tx.select({ n: count() }).from(generations).where(eq(generations.keySetId, id)),
          tx.select({ n: count() }).from(providerTasks).where(eq(providerTasks.keySetId, id)),
        ]);
        if ((bound?.n ?? 0) > 0) throw busy();
        mcpProfileId = row.elevenlabsMcpProfileId;
        if ((used?.n ?? 0) > 0 || (tasks?.n ?? 0) > 0) {
          const now = deps.clock.now(), running = await hasRunningKeySetWorks(tx, id, now);
          shouldCleanupMcp = Boolean(mcpProfileId) && !running;
          await tx.update(keySets).set({
            archivedAt: row.archivedAt ?? now, enabled: false, updatedAt: now,
            ...(!running ? { elevenlabsMcpToken: null, elevenlabsMcpUrl: null, elevenlabsMcpConnectedAt: null, elevenlabsMcpLastStatus: "disconnected" } : {}),
          }).where(eq(keySets.id, id));
          return { deleted: false, archived: true };
        }
        shouldCleanupMcp = Boolean(mcpProfileId);
        await tx.delete(keySets).where(eq(keySets.id, id));
        return { deleted: true, archived: false };
      });
    } catch (error) { if (isForeignKeyViolation(error)) throw busy(); throw error; }

    registry().invalidate(id);
    if (shouldCleanupMcp && mcpProfileId && deps.config.antidebot) {
      const client = createAntidebotClient({ baseUrl: deps.config.antidebot.baseUrl, apiToken: deps.config.antidebot.apiToken });
      await client.mcpDisconnect(mcpProfileId).catch(() => {});
      const profileRemoved = await client.deleteProfile(mcpProfileId).then(() => true, (e) => e instanceof AntidebotError && e.status === 404);
      if (profileRemoved && result.archived) {
        await deps.db.update(keySets).set({ elevenlabsMcpProfileId: null }).where(and(eq(keySets.id, id), eq(keySets.elevenlabsMcpProfileId, mcpProfileId)));
      }
    }
    return c.json(result satisfies DeleteKeySetResponse);
  });

  app.get("/api/admin/pricing", async (c) => c.json(await pricingOf(deps)));
  app.patch("/api/admin/pricing", async (c) => {
    await updateServiceSettings(deps.db, updatePricingBodySchema.parse(await readJson(c)));
    registry().invalidate(); await notifyAllUsers(deps);
    return c.json(await pricingOf(deps));
  });
  app.get("/api/admin/pricing/elevenlabs", async (c) => c.json(await elevenLabsPricingOf(deps)));
  app.put("/api/admin/pricing/elevenlabs", async (c) => {
    await updateServiceSettings(deps.db, { elevenlabsOverrides: elevenLabsOverridesBodySchema.parse(await readJson(c)) });
    registry().invalidate(); await notifyAllUsers(deps);
    return c.json(await elevenLabsPricingOf(deps));
  });
};
