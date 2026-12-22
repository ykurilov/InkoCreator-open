// Межпроцессная блокировка по pg_advisory_lock с ограничением соединений пула и переиспользованием клиента.
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { createLimiter, type Limiter } from "../files/limiter.ts";

/** Максимум одновременных долгих advisory-lock соединений на один namespace на процесс (в сумме <= 4 при двух namespace). */
const ADVISORY_LOCK_CONCURRENCY = 2;

type PoolClientLike = { query(sql: string, params?: unknown[]): Promise<unknown>; release(err?: boolean | Error): void };
type PoolLike = { connect(): Promise<PoolClientLike> };

const queues = new Map<string, Promise<unknown>>();
const limiters = new WeakMap<object, Map<string, Limiter>>();

function inQueue<T>(queueKey: string, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(queueKey) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  queues.set(queueKey, tail);
  void tail.then(() => { if (queues.get(queueKey) === tail) queues.delete(queueKey); });
  return run;
}

function limiterFor(pool: object, namespace: string): Limiter {
  let byNamespace = limiters.get(pool);
  if (!byNamespace) limiters.set(pool, (byNamespace = new Map()));
  let limiter = byNamespace.get(namespace);
  if (!limiter) byNamespace.set(namespace, (limiter = createLimiter(ADVISORY_LOCK_CONCURRENCY)));
  return limiter;
}

/**
 * Держит pg_advisory_lock(namespace, key) на одном выделенном соединении пула и передаёт `lockedDb`,
 * привязанный к этому же соединению: чтение и короткие транзакции внутри не берут второе соединение из пула.
 */
export function withKeySetAdvisoryLock<T>(
  db: Db,
  namespace: string,
  key: string,
  work: (lockedDb: Db) => Promise<T>,
): Promise<T> {
  const queueKey = `${namespace}:${key}`;
  const pool = (db as { $client?: PoolLike }).$client;
  if (!pool || typeof pool.connect !== "function") {
    return inQueue(queueKey, () => work(db));
  }
  const limiter = limiterFor(pool, namespace);
  return inQueue(queueKey, () =>
    limiter(async () => {
      const client = await pool.connect();
      let acquired = false;
      let destroy = false;
      try {
        await client.query("select pg_advisory_lock(hashtext($1), hashtext($2))", [namespace, key]);
        acquired = true;
        const lockedDb = drizzle(client as unknown as PoolClient, { schema });
        return await work(lockedDb);
      } catch (error) {
        if (!acquired) destroy = true;
        throw error;
      } finally {
        if (acquired) {
          await client.query("select pg_advisory_unlock(hashtext($1), hashtext($2))", [namespace, key]).catch(() => { destroy = true; });
        }
        client.release(destroy);
      }
    }),
  );
}
