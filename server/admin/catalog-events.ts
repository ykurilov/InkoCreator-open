import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";

type Deps = Pick<AppDeps, "db" | "bus">;
const catalogChanged = { type: "catalog", data: {} } as const;

export const notifyCatalogChanged = (deps: Pick<AppDeps, "bus">, userIds: string[]) => { for (const id of userIds) deps.bus.publish(id, catalogChanged); };
export const notifyKeySetUsers = async (deps: Deps, keySetId: string, db: Pick<Db | Tx, "select"> = deps.db) =>
  notifyCatalogChanged(deps, (await db.select({ id: users.id }).from(users).where(eq(users.keySetId, keySetId))).map((r) => r.id));
export const notifyAllUsers = async (deps: Deps) =>
  notifyCatalogChanged(deps, (await deps.db.select({ id: users.id }).from(users)).map((r) => r.id));
