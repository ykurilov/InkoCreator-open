import { asc, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { users } from "../db/schema.ts";
import { HttpError } from "../http/errors.ts";

type AccessState = Pick<typeof users.$inferSelect, "access" | "accessUntil">;
const stays = (a: AccessState) => a.access === "active" && a.accessUntil === null;

export async function assertAdminRemains(tx: Tx, targetId: string, change: { access?: AccessState["access"]; accessUntil?: Date | null }): Promise<void> {
  const admins = await tx.select({ id: users.id, access: users.access, accessUntil: users.accessUntil }).from(users).where(eq(users.role, "admin")).orderBy(asc(users.id)).for("update");
  const target = admins.find((a) => a.id === targetId);
  if (!target || !stays(target)) return;
  const after = { access: change.access ?? target.access, accessUntil: change.accessUntil !== undefined ? change.accessUntil : target.accessUntil };
  if (stays(after) || admins.some((a) => a.id !== targetId && stays(a))) return;
  throw new HttpError(409, "conflict", "Нужен хотя бы один активный админ без срока доступа: этому админу закрыть доступ нельзя");
}
