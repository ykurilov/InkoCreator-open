import { loadConfig, type Config } from "@server/config";
import { createApp } from "@server/app";
import type { Db } from "@server/db/client";
import { systemClock, type App, type AppDeps } from "@server/deps";
import { createMemoryEventBus } from "@server/events/bus";

/** Настройки тестового режима: тестовый вход и подделка провайдера. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://unused",
      TEST_LOGIN: "1",
      IMAGE_PROVIDER: "fake",
      FILES_DIR: "tmp/test-files",
      FILES_URL_SECRET: "test-files-secret-0123456789abcdef",
      // Тесты наполняют ленту пачкой запусков. Лимит работ одновременно проверяют свои тесты с явным числом.
      MAX_ACTIVE_WORKS: "1000",
    }),
    ...overrides,
  };
}

/** Приложение поверх тестовой базы: запросы через `app.request(...)`, без сети. */
export function createTestApp(db: Db, overrides: Partial<AppDeps> = {}, extraRoutes?: (app: App, deps: AppDeps) => void) {
  const deps: AppDeps = { config: testConfig(), db, bus: createMemoryEventBus(), clock: systemClock, ...overrides };
  return { app: createApp(deps, { beforeRoutes: extraRoutes && ((app) => extraRoutes(app, deps)) }), deps };
}
