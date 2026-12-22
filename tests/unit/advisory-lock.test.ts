import { describe, expect, it } from "vitest";
import type { Db } from "@server/db/client";
import { withKeySetAdvisoryLock } from "@server/key-sets/advisory-lock";

function makeFakePoolDb() {
  const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          queries.push({ sql, params });
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  return { db: { $client: pool } as unknown as Db, queries };
}

describe("withKeySetAdvisoryLock", () => {
  it("использует раздельные лимитеры (2 слота) на каждый namespace: занятый webhook_setup не блокирует mcp_finalize", async () => {
    const { db } = makeFakePoolDb();
    let releaseWh1!: () => void;
    let releaseWh2!: () => void;
    let wh1Entered!: () => void;
    let wh2Entered!: () => void;
    const wh1Gate = new Promise<void>((r) => (releaseWh1 = r));
    const wh2Gate = new Promise<void>((r) => (releaseWh2 = r));
    const wh1Ready = new Promise<void>((r) => (wh1Entered = r));
    const wh2Ready = new Promise<void>((r) => (wh2Entered = r));

    // Занимаем оба слота (2) в namespace inko_webhook_setup
    const wh1 = withKeySetAdvisoryLock(db, "inko_webhook_setup", "ks-1", async () => {
      wh1Entered();
      await wh1Gate;
      return "wh1";
    });
    const wh2 = withKeySetAdvisoryLock(db, "inko_webhook_setup", "ks-2", async () => {
      wh2Entered();
      await wh2Gate;
      return "wh2";
    });
    await Promise.all([wh1Ready, wh2Ready]);

    // Третий запрос в inko_webhook_setup должен ждать освобождения слота
    let wh3Started = false;
    const wh3 = withKeySetAdvisoryLock(db, "inko_webhook_setup", "ks-3", async () => {
      wh3Started = true;
      return "wh3";
    });

    // А запрос в inko_mcp_finalize должен пройти СРАЗУ, не дожидаясь inko_webhook_setup!
    const mcpOutcome = await Promise.race([
      withKeySetAdvisoryLock(db, "inko_mcp_finalize", "ks-1", async () => "mcp-ok"),
      new Promise<string>((r) => setTimeout(() => r("blocked"), 150)),
    ]);
    expect(mcpOutcome).toBe("mcp-ok");
    expect(wh3Started).toBe(false);

    releaseWh1();
    releaseWh2();
    await expect(Promise.all([wh1, wh2, wh3])).resolves.toEqual(["wh1", "wh2", "wh3"]);
    expect(wh3Started).toBe(true);
  });
});
