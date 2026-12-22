import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { users } from "../db/schema.ts";

export type UserRow = typeof users.$inferSelect;

const LAST_SEEN_STEP_MS = 60_000;

/** Время последнего визита пишется не чаще раза в минуту: иначе каждый запрос был бы записью в базу. */
export function lastSeenIsStale(row: Pick<UserRow, "lastSeenAt">, now: Date): boolean {
  return !row.lastSeenAt || now.getTime() - row.lastSeenAt.getTime() >= LAST_SEEN_STEP_MS;
}

export async function touchLastSeen(db: Db, id: string, now: Date): Promise<void> {
  await db
    .update(users)
    .set({ lastSeenAt: now })
    .where(sql`${users.id} = ${id} AND (${users.lastSeenAt} IS NULL OR ${users.lastSeenAt} <= ${new Date(now.getTime() - LAST_SEEN_STEP_MS)})`);
}
