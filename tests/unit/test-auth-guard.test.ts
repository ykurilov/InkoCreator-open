import { describe, expect, it } from "vitest";
import { createApp } from "@server/app";
import { loadConfig } from "@server/config";
import type { Db } from "@server/db/client";
import { systemClock, type AppDeps } from "@server/deps";
import { createMemoryEventBus } from "@server/events/bus";

// Тестовый вход — только при TEST_LOGIN=1. Без него маршрутов /api/test/* нет.

const baseEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://unused",
  IMAGE_PROVIDER: "fake",
  FILES_URL_SECRET: "test-files-secret-0123456789abcdef",
};

/** База не нужна: при отказе до неё дело не доходит, а любое обращение — ошибка теста. */
const unreachableDb = new Proxy({} as Db, {
  get() {
    throw new Error("к базе обращаться не должны");
  },
});

function appFor(env: Record<string, string>) {
  const deps: AppDeps = { config: loadConfig({ ...baseEnv, ...env }), db: unreachableDb, bus: createMemoryEventBus(), clock: systemClock };
  return createApp(deps);
}

describe("тестовый вход", () => {
  it("без TEST_LOGIN маршрутов тестового входа нет", async () => {
    const app = appFor({});
    for (const path of ["/api/test/login", "/api/test/logout"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "x@test.local" }),
      });
      expect(response.status).toBe(404);
    }
  });

  it("cookie с мусором вместо токена не даёт входа и не идёт в базу", async () => {
    const response = await appFor({}).request("/api/auth/me", {
      headers: { cookie: "inko_session=admin%40test.local", accept: "application/json" },
    });
    expect(response.status).toBe(401);
  });

  it("TEST_LOGIN вне NODE_ENV=test запрещён", () => {
    expect(() => loadConfig({ ...baseEnv, NODE_ENV: "production", TEST_LOGIN: "1", PUBLIC_BASE_URL: "https://x.example" })).toThrow();
  });
});
