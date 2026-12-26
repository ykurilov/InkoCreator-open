import { and, asc, count, desc, eq, gt, ilike, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import { usersFilterSchema, usersListQuerySchema, type UserSort } from "@shared/api/admin-reports";
import { likeContains } from "../db/like.ts";
import { creditLots, users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { notFound } from "../http/errors.ts";

type Filter = z.output<typeof usersFilterSchema>;
type UserRow = typeof users.$inferSelect;
export type LotsSummary = { burned: number; expiring: number; expiresAt: string | null };

export function idParam(c: Context): string {
  const parsed = z.uuid().safeParse(c.req.param("id"));
  if (!parsed.success) throw notFound();
  return parsed.data;
}

export async function lotsByUser(deps: Pick<AppDeps, "db" | "clock">, userIds: string[]): Promise<Map<string, LotsSummary>> {
  if (userIds.length === 0) return new Map();
  const now = deps.clock.now();
  const rows = await deps.db
    .select({
      userId: creditLots.userId,
      burned: sql<number>`(coalesce(sum(${creditLots.remaining}) filter (where ${creditLots.expiresAt} <= ${now}), 0))::int`,
      expiring: sql<number>`(coalesce(sum(${creditLots.remaining}) filter (where ${creditLots.expiresAt} > ${now}), 0))::int`,
      expiresAt: sql<string | null>`min(${creditLots.expiresAt}) filter (where ${creditLots.expiresAt} > ${now} and ${creditLots.remaining} > 0)`,
    })
    .from(creditLots)
    .where(and(inArray(creditLots.userId, userIds), isNull(creditLots.closedAt), gt(creditLots.remaining, 0)))
    .groupBy(creditLots.userId);
  return new Map(rows.map((r) => [r.userId, { burned: r.burned, expiring: r.expiring, expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null }]));
}

function accessCondition(access: Filter["access"], now: Date): SQL | undefined {
  if (!access) return undefined;
  if (access === "expired") return and(eq(users.access, "active"), isNotNull(users.accessUntil), lte(users.accessUntil, now));
  if (access === "active") return and(eq(users.access, "active"), or(isNull(users.accessUntil), gt(users.accessUntil, now)));
  return eq(users.access, access);
}

function keySetCondition(keySetId: Filter["keySetId"]): SQL | undefined {
  if (!keySetId) return undefined;
  return keySetId === "none" ? isNull(users.keySetId) : eq(users.keySetId, keySetId);
}

function whereOf(filter: Filter, now: Date): SQL | undefined {
  return and(
    filter.query ? or(ilike(users.email, likeContains(filter.query)), ilike(users.name, likeContains(filter.query))) : undefined,
    accessCondition(filter.access, now),
    filter.role ? eq(users.role, filter.role) : undefined,
    keySetCondition(filter.keySetId),
  );
}

function shownBalanceSql(now: Date): SQL {
  return sql`(${users.balance} - coalesce((select sum(${creditLots.remaining}) from ${creditLots} where ${creditLots.userId} = ${users.id} and ${creditLots.closedAt} is null and ${creditLots.remaining} > 0 and ${creditLots.expiresAt} <= ${now}), 0))`;
}

function orderOf(sort: UserSort, now: Date): SQL[] {
  const newest = [desc(users.createdAt), desc(users.id)];
  if (sort === "created_asc") return [asc(users.createdAt), asc(users.id)];
  if (sort === "seen_desc") return [sql`${users.lastSeenAt} desc nulls last`, ...newest];
  if (sort === "email_asc") return [asc(users.email), asc(users.id)];
  if (sort === "balance_desc") return [sql`${shownBalanceSql(now)} desc`, ...newest];
  if (sort === "balance_asc") return [sql`${shownBalanceSql(now)} asc`, desc(users.id)];
  return newest;
}

export const parseUsersFilter = (query: Record<string, string>): Filter =>
  usersFilterSchema.parse(Object.fromEntries(Object.entries(query).filter(([, v]) => v !== "")));

export const parseUsersListQuery = (query: Record<string, string>) =>
  usersListQuerySchema.parse(Object.fromEntries(Object.entries(query).filter(([, v]) => v !== "")));

export async function findUsers(deps: Pick<AppDeps, "db" | "clock">, filter: Filter, page: { limit: number; offset?: number }): Promise<UserRow[]> {
  const now = deps.clock.now();
  return deps.db.select().from(users).where(whereOf(filter, now)).orderBy(...orderOf(filter.sort, now)).limit(page.limit).offset(page.offset ?? 0);
}

export async function countUsers(deps: Pick<AppDeps, "db" | "clock">, filter: Filter): Promise<number> {
  const [row] = await deps.db.select({ total: count() }).from(users).where(whereOf(filter, deps.clock.now()));
  return row?.total ?? 0;
}
