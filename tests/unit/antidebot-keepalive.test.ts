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
});
