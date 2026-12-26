// Middleware проверки сессии и доступа (requireUser, requireAdmin, currentUser, pageUser).
import type { Context, MiddlewareHandler } from "hono";
import type { SessionUser } from "@shared/api/common";
import type { AppDeps, AppEnv } from "../deps.ts";
import { noteRequestUser } from "../error-log/index.ts";
import { forbidden, unauthenticated, type HttpError } from "../http/errors.ts";
import { accessEnded, accessState } from "./accounts.ts";
import { findSession, renewalDue, renewSession, sessionToken, writeSessionCookie, type Session, type UserRow } from "./sessions.ts";
import { lastSeenIsStale, touchLastSeen } from "./users.ts";

export const toSessionUser = (row: UserRow): SessionUser => ({
  id: row.id,
  email: row.email,
  name: row.name,
  role: row.role,
  mcpEnabled: row.role === "admin" || row.mcpEnabled,
});

export async function readSession(c: Context, deps: AppDeps): Promise<Session | null> {
  const token = sessionToken(c);
  if (!token) return null;
  const found = await findSession(deps.db, token, deps.clock.now());
  return found && { id: found.id, user: found.user };
}

type Outcome = { kind: "allowed"; user: SessionUser; session: AppEnv["Variables"]["session"] } | { kind: "denied"; error: HttpError };

async function resolve(c: Context, deps: AppDeps): Promise<Outcome> {
  const token = sessionToken(c);
  if (!token) return { kind: "denied", error: unauthenticated() };
  const now = deps.clock.now();
  const session = await findSession(deps.db, token, now);
  if (!session) return { kind: "denied", error: unauthenticated() };
  const state = accessState(session.user, now);
  if (state !== "open") return { kind: "denied", error: accessEnded(state) };
  if (renewalDue(session.renewedAt, now)) {
    await renewSession(deps.db, session.id, now);
    writeSessionCookie(c, deps, token);
  }
  if (lastSeenIsStale(session.user, now)) await touchLastSeen(deps.db, session.user.id, now);
  return { kind: "allowed", user: toSessionUser(session.user), session: { id: session.id, accessUntil: session.user.accessUntil } };
}

function guard(deps: AppDeps, check: (user: SessionUser) => HttpError | null): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const outcome = await resolve(c, deps);
    if (outcome.kind === "denied") throw outcome.error;
    const error = check(outcome.user);
    if (error) throw error;
    c.set("user", outcome.user);
    c.set("session", outcome.session);
    noteRequestUser(outcome.user.id);
    await next();
  };
}

export const requireUser = (deps: AppDeps): MiddlewareHandler<AppEnv> => guard(deps, () => null);
export const requireAdmin = (deps: AppDeps): MiddlewareHandler<AppEnv> => guard(deps, (u) => (u.role === "admin" ? null : forbidden()));

export async function currentUser(c: Context, deps: AppDeps): Promise<SessionUser | null> {
  const known = (c as Context<AppEnv>).get("user");
  if (known) return known;
  const outcome = await resolve(c, deps);
  if (outcome.kind === "allowed") return outcome.user;
  if (outcome.error.status === 401) return null;
  throw outcome.error;
}

export const pageIdentity = (deps: AppDeps, c: Context): Promise<Session | null> => readSession(c, deps);
export const pageUser = async (deps: AppDeps, session: Session): Promise<SessionUser | null> =>
  accessState(session.user, deps.clock.now()) === "open" ? toSessionUser(session.user) : null;
