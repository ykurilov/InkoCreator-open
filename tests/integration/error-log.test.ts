import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as access from "@server/access/index";
import { configureErrorLog, flushErrorLog } from "@server/error-log/index";
import type { ErrorRecord } from "@server/error-log/record";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Журнал ошибок в работе приложения: id запроса, маршрут и пользователь подставляются сами; обрыв клиента — не ошибка;
// отчёты страницы — в тот же журнал с лимитом частоты.

const testDb = useTestDatabase();
let dir = "";

beforeEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), "error-log-it-"));
  configureErrorLog({ dir, instance: "blue" });
});
afterAll(() => {
  configureErrorLog();
  rmSync(dir, { recursive: true, force: true });
});

// Запись в файл идёт в фоне: сначала дождаться её.
const journal = async (): Promise<ErrorRecord[]> => {
  await flushErrorLog();
  return readdirSync(dir).flatMap((name) =>
    readFileSync(join(dir, name), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ErrorRecord),
  );
};

async function setup() {
  const { app, deps } = createTestApp(testDb.current.db);
  app.get("/boom", access.requireUser(deps), () => {
    throw new Error("upstream failed: token=abcd1234secret");
  });
  return { app, me: await loginAs(testDb.current.db) };
}

describe("журнал ошибок приложения", () => {
  it("необработанная ошибка маршрута: id запроса, шаблон маршрута, пользователь, без секрета", async () => {
    const { app, me } = await setup();
    const response = await app.request("/boom", { headers: me.headers });
    expect(response.status).toBe(500);
    const [record] = await journal();
    expect(record).toMatchObject({ level: "error", event: "http.unhandled", route: "GET /boom", userId: me.user.id });
    expect(record!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(record)).not.toContain("abcd1234secret");
  });

  it("клиент ушёл посреди запроса — в журнал не пишется", async () => {
    const { app, me } = await setup();
    const controller = new AbortController();
    controller.abort();
    await app.request(new Request("http://localhost/boom", { headers: me.headers, signal: controller.signal }));
    expect(await journal()).toEqual([]);
  });

  it("ошибка страницы: запись с пользователем и страницей; сверх лимита с адреса — отбрасывается", async () => {
    const { app, me } = await setup();
    const report = (n: number) =>
      app.request("/api/client-errors", {
        method: "POST",
        headers: { ...me.headers, "content-type": "application/json", "x-real-ip": "10.1.1.1" },
        body: JSON.stringify({ kind: "error", name: "TypeError", message: `x is undefined ${n}`, stack: "TypeError: x\n at a (/assets/i.js:1:2)", page: "/feed" }),
      });
    expect((await report(0)).status).toBe(204);
    const [record] = await journal();
    expect(record).toMatchObject({ event: "browser.unhandled", module: "browser", userId: me.user.id, errorName: "TypeError" });
    expect(record!.details).toMatchObject({ kind: "error", page: "/feed" });

    for (let n = 1; n < 40; n++) await report(n);
    expect(await journal()).toHaveLength(30);
  });

  it("негодный отчёт страницы — 204 без записи", async () => {
    const { app } = await setup();
    const response = await app.request("/api/client-errors", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect(response.status).toBe(204);
    expect(await journal()).toEqual([]);
  });
});
