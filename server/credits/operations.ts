// Операции над балансом: grant, debit, charge, refund (всегда под lockWallet в одной транзакции).
import { and, eq, sql } from "drizzle-orm";
import { withTransaction, type Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { creditLots, creditOperations, users } from "../db/schema.ts";
import { isUniqueViolation } from "../db/violations.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { insertLot, returnableLots, returnToLots, takeFromLots } from "./lots.ts";
import { lockWallet, publishBalanceAfterCommit, storeWallet, type CreditsDeps, type LockedWallet } from "./wallet.ts";

export type CreditOperation = typeof creditOperations.$inferSelect;
export type { CreditsDeps };

export class InsufficientCreditsError extends Error {
  readonly available: number;
  constructor(readonly balance: number, readonly price: number) {
    super("insufficient_credits");
    this.available = balance;
  }
}

export type GrantInput = { expectedRate?: { currency: string; rate: number }; userId: string; amount: number; actorId: string | null; reason: string | null; clientId: string; expiresAt?: Date | null };
export type DebitInput = { userId: string; amount: number; actorId: string; reason: string | null; clientId: string };
export type ChargeInput = { userId: string; generationId: string; amount: number };
export type RefundInput = { userId: string; generationId: string; variantIndex: number; amount: number; reason: string };

const GRANT_ID_TAKEN = "Этот номер начисления уже занят другим начислением: обновите страницу";
const DEBIT_ID_TAKEN = "Этот номер списания уже занят другим списанием: обновите страницу";
const conflict = (message: string) => new HttpError(409, "conflict", message);

function assertPositiveCredits(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError(`credits amount must be a positive integer: ${amount}`);
}

async function insertOnce<T>(insert: () => Promise<T>, taken: string): Promise<T> {
  try { return await insert(); } catch (error) {
    if (isUniqueViolation(error)) throw conflict(taken);
    throw error;
  }
}

async function spendFromWallet(
  deps: CreditsDeps, tx: Tx, wallet: LockedWallet, userId: string, amount: number, kind: "debit" | "charge",
  extra: Partial<typeof creditOperations.$inferInsert>, conflictMsg?: string,
) {
  if (wallet.balance < amount) throw new InsufficientCreditsError(wallet.balance, amount);
  const id = newId(), fromLots = Math.min(wallet.expiring, amount);
  const doInsert = () => tx.insert(creditOperations).values({
    id, userId, kind, amount: -amount, balanceAfter: wallet.balance - amount, expiringAmount: -fromLots, ...extra,
  }).returning();
  const [operation] = conflictMsg ? await insertOnce(doInsert, conflictMsg) : await doInsert();
  const taken = await takeFromLots(tx, userId, id, fromLots, deps.clock.now());
  if (taken !== fromLots) throw new Error(`credit lots out of sync for user ${userId}: expected ${fromLots}, took ${taken}`);
  const after = await storeWallet(tx, userId, { balance: wallet.balance - amount, expiring: wallet.expiring - fromLots });
  publishBalanceAfterCommit(deps, tx, userId, after, kind);
  return { operation: operation!, balance: after.balance };
}

export const grant = (deps: CreditsDeps, input: GrantInput) => withTransaction(deps.db, (tx) => grantInTx(deps, tx, input));

export async function grantInTx(deps: CreditsDeps, tx: Tx, input: GrantInput): Promise<{ operation: CreditOperation; balance: number; repeated?: true }> {
  assertPositiveCredits(input.amount);
  const expiresAt = input.expiresAt ?? null;
  const wallet = await lockWallet(deps, tx, input.userId);
  const [existing] = await tx.select().from(creditOperations).where(and(eq(creditOperations.kind, "grant"), eq(creditOperations.clientId, input.clientId)));
  if (existing) {
    if (
      existing.userId !== input.userId ||
      existing.amount !== input.amount ||
      (existing.reason ?? null) !== (input.reason ?? null) ||
      (existing.creditLotId !== null) !== (expiresAt !== null)
    ) {
      throw conflict(GRANT_ID_TAKEN);
    }
    if (existing.creditLotId !== null && expiresAt !== null) {
      const [lot] = await tx.select({ expiresAt: creditLots.expiresAt }).from(creditLots).where(eq(creditLots.id, existing.creditLotId));
      if (!lot || lot.expiresAt.getTime() !== expiresAt.getTime()) throw conflict(GRANT_ID_TAKEN);
    }
    return { operation: existing, balance: wallet.balance, repeated: true };
  }
  if (input.expectedRate) {
    const [current] = await tx.select({ currency: users.creditCurrency, rate: users.creditScale }).from(users).where(eq(users.id, input.userId));
    if (current?.currency !== input.expectedRate.currency || current.rate !== input.expectedRate.rate)
      throw conflict("Изменились валюта или курс кредитов. Проверьте сумму перед начислением.");
  }
  if (expiresAt && expiresAt.getTime() <= deps.clock.now().getTime()) throw invalid([{ path: "expiresAt", message: "Срок кредитов уже прошёл" }]);
  const lotId = expiresAt ? await insertLot(tx, { userId: input.userId, credits: input.amount, expiresAt }) : null;
  const [operation] = await insertOnce(
    () => tx.insert(creditOperations).values({
      id: newId(), userId: input.userId, kind: "grant", amount: input.amount, balanceAfter: wallet.balance + input.amount,
      actorId: input.actorId, reason: input.reason, clientId: input.clientId, expiringAmount: lotId ? input.amount : 0, creditLotId: lotId,
    }).returning(),
    GRANT_ID_TAKEN,
  );
  const after = await storeWallet(tx, input.userId, { balance: operation!.balanceAfter, expiring: wallet.expiring + (lotId ? input.amount : 0) }, lotId !== null);
  publishBalanceAfterCommit(deps, tx, input.userId, after, "grant");
  return { operation: operation!, balance: after.balance };
}

export async function debit(deps: CreditsDeps, input: DebitInput): Promise<{ operation: CreditOperation; balance: number; repeated?: true }> {
  assertPositiveCredits(input.amount);
  return withTransaction(deps.db, async (tx) => {
    const wallet = await lockWallet(deps, tx, input.userId);
    const [existing] = await tx.select().from(creditOperations).where(and(eq(creditOperations.kind, "debit"), eq(creditOperations.clientId, input.clientId)));
    if (existing) {
      if (
        existing.userId !== input.userId ||
        existing.amount !== -input.amount ||
        (existing.reason ?? null) !== (input.reason ?? null)
      ) {
        throw conflict(DEBIT_ID_TAKEN);
      }
      return { operation: existing, balance: wallet.balance, repeated: true as const };
    }
    return spendFromWallet(deps, tx, wallet, input.userId, input.amount, "debit", { actorId: input.actorId, reason: input.reason, clientId: input.clientId }, DEBIT_ID_TAKEN);
  });
}

export async function charge(deps: CreditsDeps, tx: Tx, input: ChargeInput): Promise<{ balance: number }> {
  assertPositiveCredits(input.amount);
  const wallet = await lockWallet(deps, tx, input.userId);
  const { balance } = await spendFromWallet(deps, tx, wallet, input.userId, input.amount, "charge", { generationId: input.generationId });
  return { balance };
}

async function refundParts(deps: CreditsDeps, tx: Tx, generationId: string, amount: number) {
  const [charged] = await tx
    .select({ amount: creditOperations.amount, expiringAmount: creditOperations.expiringAmount })
    .from(creditOperations)
    .where(and(eq(creditOperations.generationId, generationId), eq(creditOperations.kind, "charge")));
  if (!charged) return { permanent: amount, lots: [] as { lotId: string; amount: number }[] };
  const [refunded] = await tx
    .select({ permanent: sql<number>`coalesce(sum(${creditOperations.amount} - ${creditOperations.expiringAmount}), 0)::int` })
    .from(creditOperations)
    .where(and(eq(creditOperations.generationId, generationId), eq(creditOperations.kind, "refund")));
  let left = amount;
  const take = (available: number) => { const part = Math.max(0, Math.min(left, available)); left -= part; return part; };
  const permanent = take(-(charged.amount - charged.expiringAmount) - refunded!.permanent);
  const lots: { lotId: string; amount: number }[] = [];
  for (const lot of await returnableLots(tx, generationId, deps.clock.now())) {
    const part = take(lot.amount);
    if (part > 0) lots.push({ lotId: lot.lotId, amount: part });
  }
  return { permanent, lots };
}

export async function refund(deps: CreditsDeps, tx: Tx, input: RefundInput): Promise<{ balance: number; refunded: number } | null> {
  assertPositiveCredits(input.amount);
  const wallet = await lockWallet(deps, tx, input.userId);
  const parts = await refundParts(deps, tx, input.generationId, input.amount);
  const toLots = parts.lots.reduce((sum, lot) => sum + lot.amount, 0);
  const refunded = parts.permanent + toLots;
  if (refunded === 0) return { balance: wallet.balance, refunded: 0 };
  const id = newId();
  const [operation] = await tx
    .insert(creditOperations)
    .values({
      id, userId: input.userId, kind: "refund", amount: refunded, balanceAfter: wallet.balance + refunded,
      generationId: input.generationId, variantIndex: input.variantIndex, reason: input.reason, expiringAmount: toLots,
    })
    .onConflictDoNothing({ target: [creditOperations.generationId, creditOperations.variantIndex], where: sql`kind = 'refund'` })
    .returning({ id: creditOperations.id });
  if (!operation) return null;
  await returnToLots(tx, id, parts.lots);
  const after = await storeWallet(tx, input.userId, { balance: wallet.balance + refunded, expiring: wallet.expiring + toLots });
  publishBalanceAfterCommit(deps, tx, input.userId, after, "refund");
  return { balance: after.balance, refunded };
}
