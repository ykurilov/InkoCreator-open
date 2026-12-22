// Партии кредитов со сроком (credit_lots) и движения по ним.
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { creditLotMoves, creditLots, creditOperations } from "../db/schema.ts";

const openLots = (userId: string) => and(eq(creditLots.userId, userId), isNull(creditLots.closedAt));

export async function nextSettleAt(tx: Db | Tx, userId: string): Promise<Date | null> {
  const [row] = await tx.select({ at: sql<string | null>`min(${creditLots.expiresAt})` }).from(creditLots).where(openLots(userId));
  return row?.at ? new Date(row.at) : null;
}

export async function nearestExpiry(tx: Db | Tx, userId: string): Promise<Date | null> {
  const [row] = await tx.select({ at: sql<string | null>`min(${creditLots.expiresAt})` }).from(creditLots).where(and(openLots(userId), gt(creditLots.remaining, 0)));
  return row?.at ? new Date(row.at) : null;
}

export async function insertLot(tx: Tx, input: { userId: string; credits: number; expiresAt: Date }): Promise<string> {
  const id = newId();
  await tx.insert(creditLots).values({ id, userId: input.userId, credits: input.credits, remaining: input.credits, expiresAt: input.expiresAt });
  return id;
}

export async function expireLots(tx: Tx, userId: string, now: Date, balance: number): Promise<number> {
  const due = await tx
    .select({ id: creditLots.id, remaining: creditLots.remaining })
    .from(creditLots)
    .where(and(openLots(userId), lte(creditLots.expiresAt, now)))
    .orderBy(asc(creditLots.expiresAt), asc(creditLots.id));
  let burned = 0;
  for (const lot of due) {
    if (lot.remaining > 0) {
      burned += lot.remaining;
      await tx.insert(creditOperations).values({
        id: newId(), userId, kind: "expire", amount: -lot.remaining, expiringAmount: -lot.remaining, balanceAfter: balance - burned, creditLotId: lot.id,
      });
    }
    await tx.update(creditLots).set({ remaining: 0, closedAt: now }).where(eq(creditLots.id, lot.id));
  }
  return burned;
}

export async function takeFromLots(tx: Tx, userId: string, operationId: string, amount: number, now: Date): Promise<number> {
  if (amount <= 0) return 0;
  const lots = await tx
    .select({ id: creditLots.id, remaining: creditLots.remaining })
    .from(creditLots)
    .where(and(openLots(userId), gt(creditLots.remaining, 0), gt(creditLots.expiresAt, now)))
    .orderBy(asc(creditLots.expiresAt), asc(creditLots.id));
  let left = amount;
  for (const lot of lots) {
    if (left === 0) break;
    const part = Math.min(lot.remaining, left);
    left -= part;
    await tx.update(creditLots).set({ remaining: lot.remaining - part }).where(eq(creditLots.id, lot.id));
    await tx.insert(creditLotMoves).values({ operationId, lotId: lot.id, amount: -part });
  }
  return amount - left;
}

export async function returnableLots(tx: Tx, generationId: string, now: Date): Promise<{ lotId: string; amount: number }[]> {
  const rows = await tx
    .select({ lotId: creditLotMoves.lotId, amount: sql<number>`(-sum(${creditLotMoves.amount}))::int` })
    .from(creditLotMoves)
    .innerJoin(creditOperations, eq(creditOperations.id, creditLotMoves.operationId))
    .innerJoin(creditLots, eq(creditLots.id, creditLotMoves.lotId))
    .where(and(eq(creditOperations.generationId, generationId), isNull(creditLots.closedAt), gt(creditLots.expiresAt, now)))
    .groupBy(creditLotMoves.lotId, creditLots.expiresAt)
    .orderBy(sql`${creditLots.expiresAt} desc`);
  return rows.filter((row) => row.amount > 0);
}

export async function returnToLots(tx: Tx, operationId: string, parts: { lotId: string; amount: number }[]): Promise<void> {
  for (const part of parts) {
    await tx.update(creditLots).set({ remaining: sql`${creditLots.remaining} + ${part.amount}` }).where(eq(creditLots.id, part.lotId));
    await tx.insert(creditLotMoves).values({ operationId, lotId: part.lotId, amount: part.amount });
  }
}
