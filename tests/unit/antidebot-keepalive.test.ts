import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { createAntidebotClient } from "@server/antidebot/client";
import { computeJitteredIntervalMs, KEEPALIVE_INTERVAL_MS, parseExpiresAtMs, runMcpKeepalivePass } from "@server/antidebot/keepalive";
import { cipherOf, sealMcpToken } from "@server/key-sets/repo";
import { testConfig } from "../helpers/app";

describe("parseExpiresAtMs", () => {
  it("разбирает Unix-секунды (< 1e12) в миллисекунды как число и как строку", () => {
    expect(parseExpiresAtMs(1797871509)).toBe(1797871509_000);
    expect(parseExpiresAtMs(1797871509.5)).toBe(1797871509_500);
    expect(parseExpiresAtMs("1797871509")).toBe(1797871509_000);
    expect(parseExpiresAtMs("  1797871509.25  ")).toBe(1797871509_250);
  });

  it("разбирает Unix-миллисекунды (>= 1e12) без повторного умножения", () => {
    expect(parseExpiresAtMs(1797871509_000)).toBe(1797871509_000);
    expect(parseExpiresAtMs("1797871509000")).toBe(1797871509_000);
  });

  it("разбирает ISO-строку даты", () => {
    const iso = "2026-11-15T12:10:00.000Z";
    expect(parseExpiresAtMs(iso)).toBe(Date.parse(iso));
    expect(parseExpiresAtMs(" 2026-11-15T15:10:00+03:00 ")).toBe(Date.parse(iso));
  });

  it("возвращает null для пустых, нулевых, отрицательных и невалидных значений", () => {
    for (const bad of [null, undefined, "", "   ", 0, -100, "0", "-100", Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "not-a-date"]) {
      expect(parseExpiresAtMs(bad), `должно вернуть null для ${String(bad)}`).toBeNull();
    }
  });
});

describe("computeJitteredIntervalMs", () => {
  it("выдаёт интервал в пределах ±20% по умолчанию", () => {
    expect(computeJitteredIntervalMs(KEEPALIVE_INTERVAL_MS, 0.2, () => 0)).toBe(12 * 60_000);
    expect(computeJitteredIntervalMs(KEEPALIVE_INTERVAL_MS, 0.2, () => 0.5)).toBe(15 * 60_000);
    expect(computeJitteredIntervalMs(KEEPALIVE_INTERVAL_MS, 0.2, () => 1)).toBe(18 * 60_000);
  });

  it("поддерживает jitterRatio = 0 без сдвига", () => {
    expect(computeJitteredIntervalMs(60_000, 0, () => 0)).toBe(60_000);
    expect(computeJitteredIntervalMs(60_000, 0, () => 1)).toBe(60_000);
  });
});

describe("AntidebotClient.mcpPing", () => {
  it("отправляет JSON-RPC ping с числовым id: 1 и без маркера keepalive", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200 }));
    const client = createAntidebotClient({ baseUrl: "http://127.0.0.1:8787", fetch: fetchMock });

    await client.mcpPing("prof_1", "gw_tok");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    const rawBody = String(init?.body ?? "");
    expect(rawBody).not.toContain("keepalive");
    expect(JSON.parse(rawBody)).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(init?.redirect).toBe("error");
  });

  it("ограничивает размер чтения контрольного ответа Antidebot", async () => {
    const huge = "a".repeat(5 * 1024 * 1024);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(huge, { status: 200, headers: { "content-type": "application/json" } }));
    const client = createAntidebotClient({ baseUrl: "http://127.0.0.1:8787", apiToken: "tok", fetch: fetchMock });
    await expect(client.getProfile("prof_1")).rejects.toThrow(/предела|размер/i);
  });
});

describe("runMcpKeepalivePass: защита статуса pending", () => {
  it("исключает pending из SELECT и добавляет защиту от pending (с учётом NULL) в rowWhere при UPDATE", async () => {
    const dialect = new PgDialect();
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const keySetId = crypto.randomUUID();
    const row = {
      id: keySetId,
      name: "MCP Test",
      enabled: true,
      archivedAt: null,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof_1",
      elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_1/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "adb_mcp_test_token"),
      elevenlabsMcpLastStatus: "connected",
      elevenlabsMcpLastError: null,
      elevenlabsMcpProxyExitIp: null,
    };

    const selectWheres: Array<{ sql: string; params: unknown[] }> = [];
    const updateWheres: Array<{ sql: string; params: unknown[] }> = [];
    let selectCall = 0;

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: (cond: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            selectWheres.push(dialect.sqlToQuery(cond));
            selectCall++;
            return Promise.resolve(selectCall === 1 ? [row] : []);
          },
        }),
      }),
      update: () => ({
        set: () => ({
          where: (cond: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            updateWheres.push(dialect.sqlToQuery(cond));
            return Promise.resolve([]);
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          profile_id: "prof_1",
          status: "connected",
          access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
          last_error: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await runMcpKeepalivePass(
      { config, db: fakeDb as never, clock: { now: () => new Date() } },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(selectWheres.length).toBeGreaterThanOrEqual(1);
    expect(selectWheres[0]!.sql).toMatch(/elevenlabs_mcp_last_status.*is null.*elevenlabs_mcp_last_status.*<>/i);
    expect(selectWheres[0]!.params).toContain("pending");

    expect(updateWheres.length).toBe(1);
    expect(updateWheres[0]!.sql).toMatch(/elevenlabs_mcp_last_status.*is null.*elevenlabs_mcp_last_status.*<>/i);
    expect(updateWheres[0]!.params).toContain("pending");
  });

  it("Audit11 F1: recoverStalePendingMcp проверяет enabled = true и снимок elevenlabsMcpCheckedAt/updatedAt в UPDATE WHERE", async () => {
    const dialect = new PgDialect();
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const now = new Date("2026-11-15T12:00:00Z");
    const staleAt = new Date(now.getTime() - 20 * 60_000);
    const idWithCheckedAt = crypto.randomUUID();
    const idWithoutCheckedAt = crypto.randomUUID();
    const makePendingRow = (id: string, checkedAt: Date | null) => ({
      id,
      name: `MCP Pending ${id.slice(0, 4)}`,
      enabled: true,
      archivedAt: null,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof_pending",
      elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_pending/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, id, "adb_mcp_pending_tok"),
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpLastError: null,
      elevenlabsMcpProxyExitIp: null,
      elevenlabsMcpCheckedAt: checkedAt,
      updatedAt: staleAt,
    });

    const updateWheres: Array<{ sql: string; params: unknown[] }> = [];
    let selectCall = 0;

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 2) {
              return Promise.resolve([
                makePendingRow(idWithCheckedAt, staleAt),
                makePendingRow(idWithoutCheckedAt, null),
              ]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: () => ({
          where: (cond: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            updateWheres.push(dialect.sqlToQuery(cond));
            return { returning: () => Promise.resolve([]) };
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ profile_id: "prof_pending", status: "connected", last_error: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await runMcpKeepalivePass(
      { config, db: fakeDb as never, clock: { now: () => now } },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(updateWheres).toHaveLength(2);
    expect(updateWheres[0]!.sql).toMatch(/"key_sets"\."enabled"\s*=\s*\$/);
    expect(updateWheres[0]!.sql).toMatch(/"key_sets"\."elevenlabs_mcp_checked_at"\s*=\s*\$/);
    expect(updateWheres[1]!.sql).toMatch(/"key_sets"\."enabled"\s*=\s*\$/);
    expect(updateWheres[1]!.sql).toMatch(/"key_sets"\."elevenlabs_mcp_checked_at"\s+is null/i);
    expect(updateWheres[1]!.sql).toMatch(/"key_sets"\."updated_at"\s*=\s*\$/);
  });

  it("Audit12 Task4: recoverStalePendingMcp сбрасывает просроченный pending БЕЗ токена (первое подключение)", async () => {
    const dialect = new PgDialect();
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const now = new Date("2026-11-15T12:00:00Z");
    const staleAt = new Date(now.getTime() - 20 * 60_000);
    const idDisconnected = crypto.randomUUID();
    const idConnectedUnfinalized = crypto.randomUUID();
    const makeFirstPendingRow = (id: string, profileId: string) => ({
      id,
      name: `First Pending ${profileId}`,
      enabled: true,
      archivedAt: null,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: null,
      elevenlabsMcpToken: null,
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpLastError: null,
      elevenlabsMcpProxyExitIp: null,
      elevenlabsMcpCheckedAt: staleAt,
      updatedAt: staleAt,
    });

    const selectWheres: Array<{ sql: string; params: unknown[] }> = [];
    const updates: Array<{ set: Record<string, unknown>; where: { sql: string; params: unknown[] } }> = [];
    let selectCall = 0;

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: (cond: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            selectWheres.push(dialect.sqlToQuery(cond));
            selectCall++;
            if (selectCall === 2) {
              return Promise.resolve([
                makeFirstPendingRow(idDisconnected, "prof_disc"),
                makeFirstPendingRow(idConnectedUnfinalized, "prof_unfin"),
              ]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: (cond: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            updates.push({ set: patch, where: dialect.sqlToQuery(cond) });
            return { returning: () => Promise.resolve([{ id: "ok" }]) };
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const s = String(url);
      if (s.includes("prof_disc")) {
        return new Response(
          JSON.stringify({ profile_id: "prof_disc", status: "disconnected", last_error: "OAuth expired" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ profile_id: "prof_unfin", status: "connected", last_error: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const recovered = await runMcpKeepalivePass(
      { config, db: fakeDb as never, clock: { now: () => now } },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(recovered).toBe(2);
    // В SELECT pending-наборов нет фильтра elevenlabs_mcp_token IS NOT NULL
    expect(selectWheres[1]!.sql).not.toMatch(/elevenlabs_mcp_token.*is not null/i);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.set).toMatchObject({
      elevenlabsMcpLastStatus: "disconnected",
      elevenlabsMcpLastError: "OAuth expired",
    });
    expect(updates[0]!.where.sql).toMatch(/"key_sets"\."elevenlabs_mcp_token"\s+is null/i);
    // Когда Antidebot вернул connected, но токена в студии нет — не ставим connected и не пишем токен
    expect(updates[1]!.set).toMatchObject({
      elevenlabsMcpLastStatus: "error",
    });
    expect(String(updates[1]!.set.elevenlabsMcpLastError)).toMatch(/подтверждение в браузере готово.*завершите подключение mcp/i);
    expect("elevenlabsMcpToken" in updates[1]!.set).toBe(false);
  });

  it("Audit13 Task5a: recoverStalePendingMcp без токена при status=pending и pending_expires_at=null сбрасывает в disconnected после 2*pendingStaleMs", async () => {
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const now = new Date("2026-11-15T12:00:00Z");
    const freshStaleAt = new Date(now.getTime() - 20 * 60_000); // >= 15m, < 30m
    const veryStaleAt = new Date(now.getTime() - 35 * 60_000); // >= 30m (2 * pendingStaleMs)
    const idWait = crypto.randomUUID();
    const idExpire = crypto.randomUUID();
    const makeRow = (id: string, profileId: string, checkedAt: Date) => ({
      id,
      name: `NoExp ${profileId}`,
      enabled: true,
      archivedAt: null,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: null,
      elevenlabsMcpToken: null,
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpLastError: null,
      elevenlabsMcpProxyExitIp: null,
      elevenlabsMcpCheckedAt: checkedAt,
      updatedAt: checkedAt,
    });

    const updates: Array<{ set: Record<string, unknown> }> = [];
    let selectCall = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 2) {
              return Promise.resolve([
                makeRow(idWait, "prof_wait", freshStaleAt),
                makeRow(idExpire, "prof_expire", veryStaleAt),
              ]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            updates.push({ set: patch });
            return { returning: () => Promise.resolve([{ id: idExpire }]) };
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const pid = String(url).includes("prof_wait") ? "prof_wait" : "prof_expire";
      return new Response(
        JSON.stringify({ profile_id: pid, status: "pending", pending_expires_at: null, last_error: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const invalidated: string[] = [];
    const recovered = await runMcpKeepalivePass(
      {
        config,
        db: fakeDb as never,
        clock: { now: () => now },
        keySets: { invalidate: (id?: string) => { if (id) invalidated.push(id); } } as never,
      },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(recovered).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set).toMatchObject({
      elevenlabsMcpLastStatus: "disconnected",
      elevenlabsMcpLastError: "время ожидания подтверждения MCP истекло",
    });
    expect(invalidated).toEqual([idExpire]);
  });

  it("Audit13 Task5b: recoverStalePendingMcp со старым токеном проверяет pending_expires_at и сбрасывает просроченный pending", async () => {
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const now = new Date("2026-11-15T12:00:00Z");
    const staleAt20m = new Date(now.getTime() - 20 * 60_000);
    const staleAt35m = new Date(now.getTime() - 35 * 60_000);

    const idExpiredAt = crypto.randomUUID();
    const idNullExp = crypto.randomUUID();
    const idStillLive = crypto.randomUUID();
    const makeRow = (id: string, profileId: string, checkedAt: Date) => ({
      id,
      name: `TokPending ${profileId}`,
      enabled: true,
      archivedAt: null,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: profileId,
      elevenlabsMcpUrl: `http://127.0.0.1:8787/api/profiles/${profileId}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipher, id, `gw_${profileId}`),
      elevenlabsMcpLastStatus: "pending",
      elevenlabsMcpLastError: null,
      elevenlabsMcpProxyExitIp: null,
      elevenlabsMcpCheckedAt: checkedAt,
      updatedAt: checkedAt,
    });

    const updates: Array<{ set: Record<string, unknown> }> = [];
    let selectCall = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 2) {
              return Promise.resolve([
                makeRow(idExpiredAt, "prof_exp", staleAt20m),
                makeRow(idNullExp, "prof_nullexp", staleAt35m),
                makeRow(idStillLive, "prof_live", staleAt20m),
              ]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            updates.push({ set: patch });
            return { returning: () => Promise.resolve([{ id: "ok" }]) };
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const s = String(url);
      if (s.includes("prof_exp")) {
        return new Response(
          JSON.stringify({ profile_id: "prof_exp", status: "pending", pending_expires_at: new Date(now.getTime() - 60_000).toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (s.includes("prof_nullexp")) {
        return new Response(
          JSON.stringify({ profile_id: "prof_nullexp", status: "pending", pending_expires_at: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ profile_id: "prof_live", status: "pending", pending_expires_at: new Date(now.getTime() + 5 * 60_000).toISOString() }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const invalidated: string[] = [];
    const recovered = await runMcpKeepalivePass(
      {
        config,
        db: fakeDb as never,
        clock: { now: () => now },
        keySets: { invalidate: (id?: string) => { if (id) invalidated.push(id); } } as never,
      },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(recovered).toBe(2);
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.set.elevenlabsMcpLastStatus).toBe("disconnected");
      expect(String(u.set.elevenlabsMcpLastError)).toMatch(/время ожидания/i);
    }
    expect(invalidated).toEqual([idExpiredAt, idNullExp]);
  });

  it("Audit13 Task5c: recoverStalePendingMcp при 401/404 старого токена или нечитаемом токене проверяет статус мастер-токеном и выводит из pending", async () => {
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const now = new Date("2026-11-15T12:00:00Z");
    const staleAt = new Date(now.getTime() - 20 * 60_000);

    const id401Connected = crypto.randomUUID();
    const id404Gone = crypto.randomUUID();
    const idUnreadable = crypto.randomUUID();

    const rows = [
      {
        id: id401Connected,
        name: "Revoked Token",
        enabled: true,
        archivedAt: null,
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof_401",
        elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_401/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, id401Connected, "old_revoked_gw_tok"),
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpProxyExitIp: null,
        elevenlabsMcpCheckedAt: staleAt,
        updatedAt: staleAt,
      },
      {
        id: id404Gone,
        name: "Deleted Profile",
        enabled: true,
        archivedAt: null,
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof_404",
        elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_404/mcp",
        elevenlabsMcpToken: sealMcpToken(cipher, id404Gone, "old_404_gw_tok"),
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpProxyExitIp: null,
        elevenlabsMcpCheckedAt: staleAt,
        updatedAt: staleAt,
      },
      {
        id: idUnreadable,
        name: "Unreadable Token",
        enabled: true,
        archivedAt: null,
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof_unreadable",
        elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_unreadable/mcp",
        elevenlabsMcpToken: "v1:broken:ciphertext",
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpProxyExitIp: null,
        elevenlabsMcpCheckedAt: staleAt,
        updatedAt: staleAt,
      },
    ];

    const updates: Array<{ set: Record<string, unknown> }> = [];
    let selectCall = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 2) return Promise.resolve(rows);
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            updates.push({ set: patch });
            return { returning: () => Promise.resolve([{ id: "ok" }]) };
          },
        }),
      }),
    };

    const authHeadersSeen: Array<{ url: string; auth: string }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const s = String(url);
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      authHeadersSeen.push({ url: s, auth });

      if (s.includes("prof_401")) {
        if (auth === "Bearer old_revoked_gw_tok") {
          return new Response(JSON.stringify({ detail: "Invalid token" }), { status: 401 });
        }
        expect(auth).toBe("Bearer master_tok");
        // Даже если на Antidebot профиль connected, старый токен в БД мёртв → нельзя ставить connected!
        return new Response(JSON.stringify({ profile_id: "prof_401", status: "connected", last_error: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (s.includes("prof_404")) {
        return new Response(JSON.stringify({ detail: "Profile not found" }), { status: 404 });
      }
      expect(auth).toBe("Bearer master_tok");
      return new Response(JSON.stringify({ profile_id: "prof_unreadable", status: "disconnected", last_error: "OAuth reset" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const invalidated: string[] = [];
    const recovered = await runMcpKeepalivePass(
      {
        config,
        db: fakeDb as never,
        clock: { now: () => now },
        keySets: { invalidate: (id?: string) => { if (id) invalidated.push(id); } } as never,
      },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(recovered).toBe(3);
    expect(updates).toHaveLength(3);
    // 1. 401 → master вернул connected, но БД держит старый токен → error (не connected!)
    expect(updates[0]!.set.elevenlabsMcpLastStatus).toBe("error");
    // 2. 404 → master вернул 404 → disconnected
    expect(updates[1]!.set.elevenlabsMcpLastStatus).toBe("disconnected");
    // 3. Нечитаемый токен → проверен мастер-токеном → disconnected
    expect(updates[2]!.set.elevenlabsMcpLastStatus).toBe("disconnected");
    expect(invalidated).toEqual([id401Connected, id404Gone, idUnreadable]);
  });

  it("Audit14B: recoverStalePendingMcp ставит disconnected при истечении pending в master-ветке и пишет про адрес MCP при отсутствии elevenlabsMcpUrl", async () => {
    const config = testConfig({
      antidebot: {
        baseUrl: "http://127.0.0.1:8787",
        apiToken: "master_tok",
        mcpUrl: "https://api.elevenlabs.io/v1/mcp",
        oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
      },
    });
    const cipher = cipherOf(config);
    const now = new Date("2026-11-15T12:00:00Z");
    const staleAt = new Date(now.getTime() - 20 * 60_000);

    const idMasterExpired = crypto.randomUUID();
    const idNoUrl = crypto.randomUUID();

    const rows = [
      {
        id: idMasterExpired,
        name: "Master Expired Pending",
        enabled: true,
        archivedAt: null,
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof_master_exp",
        elevenlabsMcpUrl: "http://127.0.0.1:8787/api/profiles/prof_master_exp/mcp",
        elevenlabsMcpToken: "v1:broken:ciphertext",
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpProxyExitIp: null,
        elevenlabsMcpCheckedAt: staleAt,
        updatedAt: staleAt,
      },
      {
        id: idNoUrl,
        name: "Readable Token Without URL",
        enabled: true,
        archivedAt: null,
        elevenlabsMode: "mcp",
        elevenlabsMcpProfileId: "prof_no_url",
        elevenlabsMcpUrl: null,
        elevenlabsMcpToken: sealMcpToken(cipher, idNoUrl, "valid_gw_tok"),
        elevenlabsMcpLastStatus: "pending",
        elevenlabsMcpLastError: null,
        elevenlabsMcpProxyExitIp: null,
        elevenlabsMcpCheckedAt: staleAt,
        updatedAt: staleAt,
      },
    ];

    const updates: Array<{ set: Record<string, unknown> }> = [];
    let selectCall = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            selectCall++;
            if (selectCall === 2) return Promise.resolve(rows);
            return Promise.resolve([]);
          },
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => {
            updates.push({ set: patch });
            return { returning: () => Promise.resolve([{ id: "ok" }]) };
          },
        }),
      }),
    };

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const s = String(url);
      if (s.includes("prof_master_exp")) {
        return new Response(
          JSON.stringify({
            profile_id: "prof_master_exp",
            status: "pending",
            pending_expires_at: new Date(now.getTime() - 60_000).toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ profile_id: "prof_no_url", status: "connected", last_error: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const recovered = await runMcpKeepalivePass(
      { config, db: fakeDb as never, clock: { now: () => now } },
      { fetch: fetchMock, pingGapMinMs: 0, pingGapMaxMs: 0 },
    );

    expect(recovered).toBe(2);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.set).toMatchObject({
      elevenlabsMcpLastStatus: "disconnected",
      elevenlabsMcpLastError: "время ожидания подтверждения MCP истекло",
    });
    expect(updates[1]!.set.elevenlabsMcpLastStatus).toBe("error");
    expect(String(updates[1]!.set.elevenlabsMcpLastError)).toContain("не задан адрес подключения MCP");
    expect(String(updates[1]!.set.elevenlabsMcpLastError)).not.toContain("токен MCP устарел");
  });
});
