import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, inject } from "vitest";
import { connectDatabase, runMigrations, type Database } from "@server/db/client";
import { createDatabase, dropDatabase } from "../../helpers/postgres";

/**
 * Своя чистая база на каждый файл тестов: файлы идут параллельно и не мешают друг другу.
 * (Отдельная база, а не схема: миграции Drizzle ссылаются на "public".)
 */
export type TestDatabase = Database & { url: string; name: string };

export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = inject("testDatabaseAdminUrl");
  const name = `inko_t_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const url = await createDatabase(adminUrl, name);
  const database = connectDatabase(url, { max: 5 });
  await runMigrations(database.db);
  return {
    ...database,
    url,
    name,
    close: async () => {
      await database.close();
      await dropDatabase(adminUrl, name);
    },
  };
}

/** Подключить базу к файлу тестов: `const testDb = useTestDatabase();` затем `testDb.current.db`. */
export function useTestDatabase(): { current: TestDatabase } {
  const holder = {} as { current: TestDatabase };
  beforeAll(async () => {
    holder.current = await createTestDatabase();
  });
  afterAll(async () => {
    await holder.current?.close();
  });
  return holder;
}
