// Кошелёк клиента: блокировка строки, сжигание просроченных партий и публикация события balance.
import { eq } from "drizzle-orm";
import type { WalletDto } from "@shared/api/credits";
import { withTransaction, type Tx } from "../db/client.ts";
import { users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import type { BalanceEventData } from "../events/types.ts";
import { notFound } from "../http/errors.ts";
import { expireLots, nearestExpiry, nextSettleAt } from "./lots.ts";

export type CreditsDeps = Pick<AppDeps, "db" | "bus" | "clock">;
export type LockedWallet = { balance: number; expiring: number; expiresAt: Date | null };

const walletColumns = { balance: users.balance, expiring: users.expiringBalance, settleAt: users.expiringSettleAt };
const settleDue = (deps: Pick<CreditsDeps, "clock">, settleAt: Date | null) => settleAt !== null && settleAt.getTime() <= deps.clock.now().getTime();

export const walletDto = (wallet: LockedWallet): WalletDto => ({
  balance: wallet.balance,
  expiring: { amount: wallet.expiring, expiresAt: wallet.expiring > 0 ? (wallet.expiresAt?.toISOString() ?? null) : null },
});

export function publishBalanceAfterCommit(deps: Pick<CreditsDeps, "bus">, tx: Tx, userId: string, wallet: LockedWallet, reason: BalanceEventData["reason"]): void {
  const data: BalanceEventData = { ...walletDto(wallet), reason };
  tx.afterCommit(() => deps.bus.publish(userId, { type: "balance", data }));
}

export async function storeWallet(tx: Tx, userId: string, wallet: Pick<LockedWallet, "balance" | "expiring">, lotsChanged = false): Promise<LockedWallet> {
  const settle = lotsChanged ? { expiringSettleAt: await nextSettleAt(tx, userId) } : {};
  await tx.update(users).set({ balance: wallet.balance, expiringBalance: wallet.expiring, ...settle }).where(eq(users.id, userId));
  return { ...wallet, expiresAt: wallet.expiring > 0 ? await nearestExpiry(tx, userId) : null };
}

export async function lockWallet(deps: CreditsDeps, tx: Tx, userId: string): Promise<LockedWallet> {
  const [row] = await tx.select(walletColumns).from(users).where(eq(users.id, userId)).for("no key update");
  if (!row) throw notFound();
  if (!settleDue(deps, row.settleAt)) {
    return { balance: row.balance, expiring: row.expiring, expiresAt: row.expiring > 0 ? await nearestExpiry(tx, userId) : null };
  }
  const burned = await expireLots(tx, userId, deps.clock.now(), row.balance);
  const wallet = await storeWallet(tx, userId, { balance: row.balance - burned, expiring: row.expiring - burned }, true);
  if (burned > 0) publishBalanceAfterCommit(deps, tx, userId, wallet, "expire");
  return wallet;
}

export async function walletOf(deps: CreditsDeps, userId: string): Promise<WalletDto> {
  const [row] = await deps.db.select(walletColumns).from(users).where(eq(users.id, userId));
  if (!row) throw notFound();
  if (settleDue(deps, row.settleAt)) return walletDto(await withTransaction(deps.db, (tx) => lockWallet(deps, tx, userId)));
  return walletDto({ balance: row.balance, expiring: row.expiring, expiresAt: row.expiring > 0 ? await nearestExpiry(deps.db, userId) : null });
}
