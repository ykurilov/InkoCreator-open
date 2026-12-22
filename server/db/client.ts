// Подключение к PostgreSQL (Drizzle), миграции и транзакции с afterCommit.
import { fileURLToPath } from "node:url";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { logError } from "../error-log/index.ts";
import * as schema from "./schema.ts";

export type Db = NodePgDatabase<typeof schema>;
type DrizzleTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Tx = DrizzleTx & { afterCommit(action: () => void | Promise<void>): void };
export type Database = { db: Db; pool: pg.Pool; close(): Promise<void> };

export const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url));

export function connectDatabase(url: string, options: { max?: number } = {}): Database {
  const pool = new pg.Pool({ connectionString: url, max: options.max ?? 10 });
  pool.on("error", (error) => logError("db.pool_error", error, { module: "db" }));
  return { db: drizzle(pool, { schema }), pool, close: () => pool.end() };
}

export const runMigrations = (db: Db): Promise<void> => migrate(db, { migrationsFolder });

export async function withTransaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const pending: Array<() => void | Promise<void>> = [];
  const result = await db.transaction((drizzleTx) =>
    work(Object.assign(drizzleTx, { afterCommit: (action: () => void | Promise<void>) => void pending.push(action) })),
  );
  for (const action of pending) {
    try { await action(); } catch (error) { logError("db.after_commit_failed", error, { module: "db" }); }
  }
  return result;
}

export async function pingDatabase(db: Db): Promise<boolean> {
  try { await db.execute("select 1"); return true; } catch { return false; }
}
