import { newId } from "@server/db/ids";
import type { Db } from "@server/db/client";
import { users } from "@server/db/schema";
import { createSession, SESSION_COOKIE } from "@server/access/sessions";
import type { UserRole } from "@shared/api/common";
import { defaultTestKeySet } from "./key-sets.ts";

type LoginOptions = {
  role?: UserRole;
  email?: string;
  name?: string | null;
  access?: "invited" | "active" | "blocked";
  passwordHash?: string | null;
  balance?: number;
  accessUntil?: Date | null;
  /** Набор ключей: не задан — общий набор тестов, null — без набора (генерации закрыты). */
  keySetId?: string | null;
  /** Своя наценка клиента; не задана — общая из настроек сервиса. */
  priceMarkup?: number | null;
  /** Персональный доступ к клиентскому MCP (по умолчанию выключен). */
  mcpEnabled?: boolean;
};

/**
 * Вход тестовым пользователем: создаёт строку в users и настоящую сессию, отдаёт заголовки с её cookie.
 * `await app.request(path, { headers: session.headers })`.
 * Для Playwright: `context.addCookies([{ ...session.cookie, url }])` или POST /api/test/login.
 */
export async function loginAs(db: Db, options: LoginOptions = {}) {
  const id = newId();
  const email = (options.email ?? `user-${id}@test.local`).toLowerCase();
  const [user] = await db
    .insert(users)
    .values({
      id,
      email,
      name: options.name ?? null,
      role: options.role ?? "user",
      access: options.access ?? "active",
      passwordHash: options.passwordHash ?? null,
      balance: options.balance ?? 0,
      accessUntil: options.accessUntil ?? null,
      keySetId: options.keySetId === undefined ? await defaultTestKeySet(db) : options.keySetId,
      priceMarkup: options.priceMarkup ?? null,
      mcpEnabled: options.mcpEnabled ?? false,
    })
    .returning();
  const token = await createSession(db, id, new Date());
  const cookie = { name: SESSION_COOKIE, value: token };
  return { user: user!, cookie, headers: { cookie: `${cookie.name}=${token}` } };
}
