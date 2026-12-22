import { and, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { HttpError } from "../http/errors.ts";
import { ACTIVE_STATUSES } from "./state.ts";

export class ActiveLimitError extends HttpError {
  constructor(readonly active: number, readonly limit: number) {
    const free = Math.max(0, limit - active);
    super(
      429,
      "active_limit",
      free === 0
        ? `Сейчас в работе ${active} из ${limit} картинок и видео — это предел. Запустите, когда что-нибудь будет готово`
        : `Сейчас в работе ${active} из ${limit} картинок и видео, можно добавить ещё ${free}. Уменьшите количество или запустите, когда что-нибудь будет готово`,
      { active, limit },
    );
  }
}

export async function lockActiveWorks(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`active-works:${userId}`}, 0))`);
}

export async function activeWorksCount(deps: Pick<AppDeps, "clock">, db: Db | Tx, userId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(
      and(
        eq(generations.userId, userId),
        or(ne(generations.provider, "local"), gt(generations.priceTotal, 0)),
        inArray(generations.status, ACTIVE_STATUSES),
        gt(generations.deadlineAt, deps.clock.now()),
        eq(results.status, "pending"),
      ),
    );
  return row?.count ?? 0;
}

export async function assertRoomForWorks(deps: AppDeps, tx: Tx, userId: string, adding: number): Promise<void> {
  const active = await activeWorksCount(deps, tx, userId);
  if (active + adding > deps.config.maxActiveWorks) throw new ActiveLimitError(active, deps.config.maxActiveWorks);
}
