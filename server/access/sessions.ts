// Сессии входа в Postgres (в cookie случайный токен, в базе SHA-256).
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lt, ne } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Db, Tx } from "../db/client.ts";
import { sessions, users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";

export const SESSION_COOKIE = "inko_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

export type UserRow = typeof users.$inferSelect;
export type Session = { id: string; user: UserRow };

const fingerprint = (token: string) => createHash("sha256").update(token).digest("base64url");

export function sessionToken(c: Context): string | null {
  const token = getCookie(c, SESSION_COOKIE);
  return token && /^[A-Za-z0-9_-]{20,100}$/.test(token) ? token : null;
}

export function writeSessionCookie(c: Context, deps: Pick<AppDeps, "config">, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "Lax", secure: deps.config.nodeEnv === "production", maxAge: Math.floor(SESSION_TTL_MS / 1000) });
}

export function clearSessionCookie(c: Context, deps: Pick<AppDeps, "config">): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: deps.config.nodeEnv === "production" });
}

export async function createSession(db: Db | Tx, userId: string, now: Date): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.insert(sessions).values({ id: fingerprint(token), userId, createdAt: now, renewedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) });
  return token;
}

export async function findSession(db: Db, token: string, now: Date): Promise<(Session & { renewedAt: Date }) | null> {
  const [row] = await db
    .select({ id: sessions.id, renewedAt: sessions.renewedAt, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, fingerprint(token)), gt(sessions.expiresAt, now)));
  return row ?? null;
}

export const renewalDue = (renewedAt: Date, now: Date) => now.getTime() - renewedAt.getTime() >= SESSION_RENEW_AFTER_MS;

export async function renewSession(db: Db, id: string, now: Date): Promise<void> {
  await db.update(sessions).set({ renewedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) }).where(eq(sessions.id, id));
}

export async function deleteSessionByToken(db: Db, token: string): Promise<{ userId: string; sessionId: string } | null> {
  const [row] = await db.delete(sessions).where(eq(sessions.id, fingerprint(token))).returning({ userId: sessions.userId, sessionId: sessions.id });
  return row ?? null;
}

export async function deleteUserSessions(db: Db | Tx, userId: string, except?: string): Promise<void> {
  await db.delete(sessions).where(except ? and(eq(sessions.userId, userId), ne(sessions.id, except)) : eq(sessions.userId, userId));
}

export async function deleteExpiredSessions(db: Db, now: Date): Promise<void> {
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
}
