import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { users } from "../db/schema.ts";
import { notFound } from "../http/errors.ts";

/** Баланс пользователя; неизвестный пользователь — 404. */
export async function balanceOf(db: Db | Tx, userId: string): Promise<number> {
  const [row] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
  if (!row) throw notFound();
  return row.balance;
}
