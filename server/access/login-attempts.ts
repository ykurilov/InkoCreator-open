// Защита от перебора паролей (общий счётчик в Postgres).
import { and, count, eq, gt, inArray, lt, min, or, sql } from "drizzle-orm";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { loginFailures } from "../db/schema.ts";

export const LOGIN_LIMITS = { perPair: 5, perAddress: 30, perEmail: 50, windowMs: 15 * 60 * 1000 } as const;
const KEEP_MS = 24 * 60 * 60 * 1000;

const emailKey = (email: string) => `email:${email}`;
const pairPrefix = (email: string) => `pair:${email}|`;
const pairKey = (email: string, address: string) => `${pairPrefix(email)}${address}`;

export type LoginAttempt = { ids: string[]; email: string; address: string };

export async function startLoginAttempt(
  db: Db, keys: { email: string; address: string }, now: Date,
): Promise<{ attempt: LoginAttempt } | { retryAfterSeconds: number }> {
  const limits = new Map([
    [`${pairPrefix(keys.email)}${keys.address}`, LOGIN_LIMITS.perPair],
    [`ip:${keys.address}`, LOGIN_LIMITS.perAddress],
    [emailKey(keys.email), LOGIN_LIMITS.perEmail],
  ]);
  const sortedKeys = [...limits.keys()].sort();
  return withTransaction(db, async (tx) => {
    for (const key of sortedKeys) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('inko_login_attempt'), hashtext(${key}))`);
    }
    const rows = sortedKeys.map((key) => ({ id: newId(), key, at: now }));
    await tx.insert(loginFailures).values(rows);
    const ids = rows.map((r) => r.id);

    const counts = await tx
      .select({ key: loginFailures.key, attempts: count(), oldest: min(loginFailures.at) })
      .from(loginFailures)
      .where(and(inArray(loginFailures.key, sortedKeys), gt(loginFailures.at, new Date(now.getTime() - LOGIN_LIMITS.windowMs))))
      .groupBy(loginFailures.key);
    let waitMs = 0;
    for (const row of counts) {
      if (row.attempts > limits.get(row.key)! && row.oldest) {
        waitMs = Math.max(waitMs, new Date(row.oldest).getTime() + LOGIN_LIMITS.windowMs - now.getTime());
      }
    }
    if (waitMs > 0) {
      await tx.delete(loginFailures).where(inArray(loginFailures.id, ids));
      return { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    await tx.delete(loginFailures).where(lt(loginFailures.at, new Date(now.getTime() - KEEP_MS)));
    return { attempt: { ids, email: keys.email, address: keys.address } };
  });
}

export async function loginSucceeded(db: Db | Tx, attempt: LoginAttempt): Promise<void> {
  await db.delete(loginFailures).where(or(inArray(loginFailures.id, attempt.ids), eq(loginFailures.key, pairKey(attempt.email, attempt.address))));
}

export async function clearEmailFailures(db: Db | Tx, email: string): Promise<void> {
  await db.delete(loginFailures).where(or(eq(loginFailures.key, emailKey(email)), sql`starts_with(${loginFailures.key}, ${pairPrefix(email)})`));
}
