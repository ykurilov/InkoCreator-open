// Доступ клиента к набору ключей и валюте.
import { eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db/client.ts";
import { keySets, users } from "../db/schema.ts";
import type { ProviderAccess } from "../generation/provider-choice.ts";
import { HttpError } from "../http/errors.ts";
import { keySetsOf, type KeySetRegistry } from "./registry.ts";

export type ClientBlock = "no_key_set" | "key_set_disabled" | "key_set_unavailable";
export type ClientAccess = { keySetId: string | null; blocked?: ClientBlock; access: ProviderAccess; markup: number; creditScale?: number; creditCurrency?: "RUB" | "USD" | "EUR" | null };

export const CLIENT_BLOCK_MESSAGES: Record<ClientBlock, string> = {
  no_key_set: "Генерация пока не подключена: администратор ещё не назначил вам набор ключей",
  key_set_disabled: "Генерация временно недоступна: набор ключей выключен администратором",
  key_set_unavailable: "Генерация временно недоступна: набор ключей недоступен, напишите администратору",
};

type Deps = { config: Config; db: Db; keySets?: KeySetRegistry };

export async function clientAccessFor(deps: Deps, userId: string): Promise<ClientAccess> {
  const [user] = await deps.db.select({ keySetId: users.keySetId, creditScale: users.creditScale, creditCurrency: users.creditCurrency }).from(users).where(eq(users.id, userId));
  const pricing = { markup: 1, creditScale: user?.creditCurrency ? user.creditScale ?? 1 : 1, creditCurrency: user?.creditCurrency };
  const keySetId = user?.keySetId ?? null;
  if (!keySetId) return { keySetId: null, blocked: "no_key_set", access: {}, ...pricing };
  const registry = keySetsOf(deps);
  const [status, access] = await Promise.all([registry.status(keySetId), registry.access(keySetId)]);
  if (status?.broken) return { keySetId, blocked: "key_set_unavailable", access: {}, ...pricing };
  if (!status || !status.enabled || status.archived) return { keySetId, blocked: "key_set_disabled", access: {}, ...pricing };
  return { keySetId, access, ...pricing };
}

export async function launchAccessFor(deps: Deps, userId: string): Promise<ClientAccess & { keySetId: string }> {
  const client = await clientAccessFor(deps, userId);
  if (client.blocked || !client.keySetId) {
    const code = client.blocked ?? "no_key_set";
    throw new HttpError(403, code, CLIENT_BLOCK_MESSAGES[code]);
  }
  return client as ClientAccess & { keySetId: string };
}

export async function assertLaunchKeySet(tx: Tx, userId: string, keySetId: string): Promise<void> {
  const [user] = await tx.select({ keySetId: users.keySetId }).from(users).where(eq(users.id, userId));
  if (!user?.keySetId) throw new HttpError(403, "no_key_set", CLIENT_BLOCK_MESSAGES.no_key_set);
  if (user.keySetId !== keySetId) throw new HttpError(409, "conflict", "Набор ключей сменился — повторите запуск");
  const [row] = await tx.select({ enabled: keySets.enabled, archivedAt: keySets.archivedAt }).from(keySets).where(eq(keySets.id, keySetId)).for("share");
  if (!row || !row.enabled || row.archivedAt) throw new HttpError(403, "key_set_disabled", CLIENT_BLOCK_MESSAGES.key_set_disabled);
}
