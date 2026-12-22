// Доступ клиента к набору ключей и наценке.
import { eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db/client.ts";
import { keySets, users } from "../db/schema.ts";
import type { ProviderAccess } from "../generation/provider-choice.ts";
import { HttpError } from "../http/errors.ts";
import { loadServiceSettings } from "../service-settings/index.ts";
import { keySetsOf, type KeySetRegistry } from "./registry.ts";

export type ClientBlock = "no_key_set" | "key_set_disabled" | "key_set_unavailable";
export type ClientAccess = { keySetId: string | null; blocked?: ClientBlock; access: ProviderAccess; markup: number };

export const CLIENT_BLOCK_MESSAGES: Record<ClientBlock, string> = {
  no_key_set: "Генерация пока не подключена: администратор ещё не назначил вам набор ключей",
  key_set_disabled: "Генерация временно недоступна: набор ключей выключен администратором",
  key_set_unavailable: "Генерация временно недоступна: набор ключей недоступен, напишите администратору",
};

type Deps = { config: Config; db: Db; keySets?: KeySetRegistry };

export async function clientAccessFor(deps: Deps, userId: string): Promise<ClientAccess> {
  const [[user], settings] = await Promise.all([
    deps.db.select({ keySetId: users.keySetId, priceMarkup: users.priceMarkup }).from(users).where(eq(users.id, userId)),
    loadServiceSettings(deps.db),
  ]);
  const markup = user?.priceMarkup ?? settings.priceMarkup;
  const keySetId = user?.keySetId ?? null;
  if (!keySetId) return { keySetId: null, blocked: "no_key_set", access: {}, markup };
  const registry = keySetsOf(deps);
  const [status, access] = await Promise.all([registry.status(keySetId), registry.access(keySetId)]);
  if (status?.broken) return { keySetId, blocked: "key_set_unavailable", access: {}, markup };
  if (!status || !status.enabled || status.archived) return { keySetId, blocked: "key_set_disabled", access: {}, markup };
  return { keySetId, access, markup };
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
