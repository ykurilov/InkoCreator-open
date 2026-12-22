import { eq } from "drizzle-orm";
import {
  createUserBodySchema,
  debitBodySchema,
  grantBodySchema,
  operationsQuerySchema,
  setPasswordBodySchema,
  updateUserBodySchema,
  type AdminUser,
  type ListUsersResponse,
  type UserResponse,
} from "@shared/api/admin";
import { createAccount, deleteUserSessions, invalidateViewerUser, requireAdmin, setPassword } from "../access/index.ts";
import { withTransaction } from "../db/client.ts";
import { isForeignKeyViolation } from "../db/violations.ts";
import * as credits from "../credits/index.ts";
import { users } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { HttpError, notFound } from "../http/errors.ts";
import { readJson } from "../http/read-json.ts";
import { antidebotVncRoutes } from "./antidebot-vnc.ts";
import { notifyCatalogChanged } from "./catalog-events.ts";
import { csvFile, csvResponse, moscowDateTime, moscowDay } from "./csv.ts";
import { assertAdminRemains } from "./last-admin.ts";
import { keySetRoutes, lockBindableKeySet } from "./key-sets.ts";
import { countUsers, findUsers, idParam, lotsByUser, parseUsersFilter, type LotsSummary } from "./users-list.ts";

const USERS_CSV_HEADER = ["Почта", "Имя", "Доступ", "Роль", "Баланс, кредиты", "Из них со сроком", "Зарегистрирован", "Последний вход"];
const accessNames: Record<AdminUser["access"], string> = { active: "Активен", invited: "Без пароля", blocked: "Заблокирован" };
const USERS_LIST_LIMIT = 200;
const USERS_EXPORT_LIMIT = 100_000;
const USERS_EXPORT_CHUNK = 5_000;

type UserRow = typeof users.$inferSelect;
const keySetGone = () => new HttpError(409, "conflict", "Набор ключей удалён — выберите другой");

function toAdminUser(row: UserRow, lots: LotsSummary = { burned: 0, expiring: 0, expiresAt: null }): AdminUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    access: row.access,
    role: row.role,
    accessUntil: row.accessUntil?.toISOString() ?? null,
    hasPassword: row.passwordHash !== null,
    balance: row.balance - lots.burned,
    expiring: { amount: lots.expiring, expiresAt: lots.expiring > 0 ? lots.expiresAt : null },
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    keySetId: row.keySetId,
    priceMarkup: null,
    creditScale: row.creditCurrency ? row.creditScale : null,
    creditCurrency: row.creditCurrency,
  };
}

async function toAdminUsers(deps: Pick<AppDeps, "db" | "clock">, rows: UserRow[]): Promise<AdminUser[]> {
  const lots = await lotsByUser(deps, rows.map((r) => r.id));
  return rows.map((r) => toAdminUser(r, lots.get(r.id)));
}

export const routes: ModuleRoutes = (app, deps) => {
  app.use("/api/admin/*", requireAdmin(deps));

  app.get("/api/admin/users", async (c) => {
    const filter = parseUsersFilter(c.req.query());
    const [rows, total] = await Promise.all([findUsers(deps, filter, { limit: USERS_LIST_LIMIT }), countUsers(deps, filter)]);
    return c.json({ users: await toAdminUsers(deps, rows), total, limit: USERS_LIST_LIMIT } satisfies ListUsersResponse);
  });

  app.get("/api/admin/users.csv", async (c) => {
    const rows = await findUsers(deps, parseUsersFilter(c.req.query()), { limit: USERS_EXPORT_LIMIT });
    const lines: (string | number | null)[][] = [];
    for (let i = 0; i < rows.length; i += USERS_EXPORT_CHUNK) {
      for (const u of await toAdminUsers(deps, rows.slice(i, i + USERS_EXPORT_CHUNK))) {
        lines.push([
          u.email, u.name, accessNames[u.access], u.role === "admin" ? "Админ" : "Пользователь",
          u.balance, u.expiring.amount, moscowDateTime(new Date(u.createdAt)), moscowDateTime(u.lastSeenAt ? new Date(u.lastSeenAt) : null),
        ]);
      }
    }
    const day = moscowDay(deps.clock.now());
    return csvResponse(csvFile(USERS_CSV_HEADER, lines), `users-${day}`, `Пользователи ${day}`);
  });

  app.get("/api/admin/users/:id", async (c) => {
    const id = idParam(c);
    const [row] = await deps.db.select().from(users).where(eq(users.id, id));
    if (!row) throw notFound();
    return c.json({ user: (await toAdminUsers(deps, [row]))[0]! } satisfies UserResponse);
  });

  app.post("/api/admin/users", async (c) => {
    const { grant, ...body } = createUserBodySchema.parse(await readJson(c));
    let created: UserRow;
    try {
      created = await withTransaction(deps.db, async (tx) => {
        if (body.keySetId) await lockBindableKeySet(tx, body.keySetId);
        const account = await createAccount(tx, body);
        if (grant) await credits.grantInTx(deps, tx, { userId: account.id, actorId: c.var.user.id, ...grant });
        return account;
      });
    } catch (error) {
      throw isForeignKeyViolation(error) ? keySetGone() : error;
    }
    const [row] = await deps.db.select().from(users).where(eq(users.id, created.id));
    return c.json({ user: (await toAdminUsers(deps, [row!]))[0] }, 201);
  });

  app.patch("/api/admin/users/:id", async (c) => {
    const id = idParam(c);
    const { access, name, accessUntil, keySetId, priceMarkup, creditScale, creditCurrency } = updateUserBodySchema.parse(await readJson(c));
    if (id === c.var.user.id && (access === "blocked" || accessUntil)) throw new HttpError(409, "conflict", "Себе закрыть доступ нельзя");
    const changes = {
      ...(access && { access }),
      ...(name !== undefined && { name }),
      ...(accessUntil !== undefined && { accessUntil }),
      ...(keySetId !== undefined && { keySetId }),
      ...(creditCurrency !== undefined && { creditCurrency }),
      ...(creditScale !== undefined && { creditScale }),
      ...(priceMarkup !== undefined && { priceMarkup }),
    };
    let updated: UserRow | undefined;
    try {
      updated = await withTransaction(deps.db, async (tx) => {
        if (keySetId) await lockBindableKeySet(tx, keySetId, id);
        if (access === "blocked" || accessUntil) await assertAdminRemains(tx, id, { access, accessUntil });
        const [row] = await tx.update(users).set(changes).where(eq(users.id, id)).returning();
        if (row && access === "blocked") await deleteUserSessions(tx, id);
        return row;
      });
    } catch (error) {
      throw isForeignKeyViolation(error) ? keySetGone() : error;
    }
    if (!updated) throw notFound();
    if (keySetId !== undefined || priceMarkup !== undefined || creditScale !== undefined || creditCurrency !== undefined) notifyCatalogChanged(deps, [id]);
    if (access === "blocked") {
      invalidateViewerUser(deps, id);
      deps.bus.publish(id, { type: "signed-out", data: {} });
    } else if (accessUntil !== undefined) {
      invalidateViewerUser(deps, id);
      deps.bus.publish(id, { type: "signed-out", data: {} });
    } else if (access !== undefined) {
      invalidateViewerUser(deps, id);
    }
    return c.json({ user: (await toAdminUsers(deps, [updated]))[0] });
  });

  app.post("/api/admin/users/:id/password", async (c) => {
    const id = idParam(c);
    const { password } = setPasswordBodySchema.parse(await readJson(c));
    const keepSession = id === c.var.user.id ? c.var.session.id : undefined;
    const updated = await setPassword(deps.db, id, password, keepSession);
    if (!updated) throw notFound();
    invalidateViewerUser(deps, id, keepSession ? { exceptSession: keepSession } : undefined);
    deps.bus.publish(id, { type: "signed-out", data: keepSession ? { exceptSession: keepSession } : {} });
    return c.json({ user: (await toAdminUsers(deps, [updated]))[0] });
  });

  app.post("/api/admin/users/:id/grants", async (c) => {
    const body = grantBodySchema.parse(await readJson(c));
    return c.json(await credits.grant(deps, { userId: idParam(c), actorId: c.var.user.id, ...body }));
  });

  app.post("/api/admin/users/:id/debits", async (c) => {
    const body = debitBodySchema.parse(await readJson(c));
    try {
      return c.json(await credits.debit(deps, { userId: idParam(c), actorId: c.var.user.id, ...body }));
    } catch (error) {
      if (error instanceof credits.InsufficientCreditsError) {
        throw new HttpError(409, "conflict", `Нельзя списать больше, чем на балансе: сейчас ${error.balance.toLocaleString("ru-RU")}`);
      }
      throw error;
    }
  });

  app.get("/api/admin/users/:id/operations", async (c) => {
    const id = idParam(c);
    const page = operationsQuerySchema.parse(c.req.query());
    await credits.balanceOf(deps.db, id);
    return c.json(await credits.listOperations(deps.db, id, page));
  });

  keySetRoutes(app, deps);
  antidebotVncRoutes(app, deps);
};
