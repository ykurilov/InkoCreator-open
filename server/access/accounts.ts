// Аккаунты: заведение админом, смена пароля, первый админ из окружения.
import { and, eq, sql } from "drizzle-orm";
import { withTransaction, type Db } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { mcpTokens, sessions, users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { HttpError } from "../http/errors.ts";
import { clearEmailFailures } from "./login-attempts.ts";
import { hashPassword } from "./passwords.ts";
import { deleteUserSessions, type UserRow } from "./sessions.ts";

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
export type AccessState = "open" | "blocked" | "expired";

export function accessState(user: Pick<UserRow, "access" | "accessUntil">, now: Date): AccessState {
  if (user.access === "blocked") return "blocked";
  if (user.accessUntil && user.accessUntil.getTime() <= now.getTime()) return "expired";
  return "open";
}

export const accessEnded = (state: Exclude<AccessState, "open">) =>
  state === "blocked"
    ? new HttpError(403, "access_blocked", "Доступ закрыт, обратитесь к администратору")
    : new HttpError(403, "access_expired", "Доступ закончился, обратитесь к администратору");

export async function createAccount(
  db: Pick<Db, "insert">,
  input: { email: string; password: string; name?: string | null; role?: UserRow["role"]; accessUntil?: Date | null; keySetId?: string | null; creditCurrency?: UserRow["creditCurrency"]; creditScale?: number | null; priceMarkup?: number | null; mcpEnabled?: boolean },
): Promise<UserRow> {
  const [created] = await db
    .insert(users)
    .values({
      id: newId(), email: normalizeEmail(input.email), passwordHash: await hashPassword(input.password),
      name: input.name?.trim() || null, role: input.role ?? "user", access: "active",
      accessUntil: input.accessUntil ?? null, keySetId: input.keySetId ?? null, priceMarkup: input.priceMarkup ?? null, creditScale: input.creditScale ?? null, creditCurrency: input.creditCurrency ?? null,
      mcpEnabled: input.mcpEnabled ?? false,
    })
    .onConflictDoNothing({ target: users.email })
    .returning();
  if (!created) throw new HttpError(409, "conflict", "Человек с такой почтой уже есть");
  return created;
}

export async function setPassword(
  db: Db,
  userId: string,
  password: string,
  keepSession?: string,
  expected?: { passwordHash: string | null; sessionId?: string },
): Promise<UserRow | null> {
  const hash = await hashPassword(password);
  return withTransaction(db, async (tx) => {
    const [row] = await tx.select({ id: users.id, passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).for("update");
    if (!row) return null;
    if (expected) {
      if (row.passwordHash !== expected.passwordHash) return null;
      if (expected.sessionId !== undefined) {
        const [session] = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(and(eq(sessions.id, expected.sessionId), eq(sessions.userId, userId)))
          .limit(1);
        if (!session) return null;
      }
    }
    const [updated] = await tx
      .update(users)
      .set({
        passwordHash: hash,
        access: sql`CASE WHEN ${users.access} = 'invited' THEN 'active'::user_access ELSE ${users.access} END`,
      })
      .where(eq(users.id, userId))
      .returning();
    await deleteUserSessions(tx, userId, keepSession);
    await tx.delete(mcpTokens).where(eq(mcpTokens.userId, userId));
    if (updated) await clearEmailFailures(tx, updated.email);
    return updated ?? null;
  });
}

export async function ensureFirstAdmin(deps: Pick<AppDeps, "db" | "config">): Promise<"exists" | "created" | "promoted" | "skipped"> {
  if ((await deps.db.select({ id: users.id }).from(users).where(eq(users.role, "admin")).limit(1)).length) return "exists";
  const first = deps.config.firstAdmin;
  if (!first) return "skipped";
  try {
    return await upsertAdmin(deps.db, first.email, first.password);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return "exists";
    throw error;
  }
}

export async function upsertAdmin(db: Db, email: string, password: string): Promise<"created" | "promoted"> {
  const normalized = normalizeEmail(email);
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, normalized));
  if (!existing) {
    await createAccount(db, { email: normalized, password, role: "admin" });
    await clearEmailFailures(db, normalized);
    return "created";
  }
  const hash = await hashPassword(password);
  await withTransaction(db, async (tx) => {
    await tx.update(users).set({ role: "admin", access: "active", accessUntil: null, passwordHash: hash }).where(eq(users.id, existing.id));
    await deleteUserSessions(tx, existing.id);
    await tx.delete(mcpTokens).where(eq(mcpTokens.userId, existing.id));
    await clearEmailFailures(tx, normalized);
  });
  return "promoted";
}
