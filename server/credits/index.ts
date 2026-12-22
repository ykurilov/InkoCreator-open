import { z } from "zod";
import { pageQuerySchema } from "@shared/api/common";
import type { WalletDto } from "@shared/api/credits";
import { requireUser } from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { listOwnHistory } from "./history.ts";
import { walletOf } from "./wallet.ts";

// Модуль credits — единственный, кто меняет баланс. Каждое изменение публикует событие `balance` в шину после
// коммита (tx.afterCommit). Кредиты бывают бессрочные и со сроком (партии, lots.ts): со сроком тратятся первыми.

export { balanceOf } from "./balance.ts";
export { lockWallet, walletOf, type CreditsDeps, type LockedWallet } from "./wallet.ts";
export { listOperations, listOwnHistory } from "./history.ts";
export {
  charge,
  debit,
  grant,
  grantInTx,
  InsufficientCreditsError,
  refund,
  type ChargeInput,
  type CreditOperation,
  type DebitInput,
  type GrantInput,
  type RefundInput,
} from "./operations.ts";

const historyQuerySchema = pageQuerySchema.extend({ cursor: z.uuid().optional() });

/**
 * GET /api/balance — баланс: клиент спрашивает его, когда сгорает партия кредитов со сроком.
 * GET /api/credits/history — история кредитов самого человека порциями (чужие операции не отдаются).
 * Начисления ведёт админка.
 */
export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/balance", requireUser(deps), async (c) => c.json((await walletOf(deps, c.var.user.id)) satisfies WalletDto));
  app.get("/api/credits/history", requireUser(deps), async (c) => {
    const page = historyQuerySchema.parse(c.req.query());
    return c.json(await listOwnHistory(deps.db, c.var.user.id, { cursor: page.cursor, limit: Math.min(page.limit, 50) }));
  });
};
