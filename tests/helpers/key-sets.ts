import type { Db } from "@server/db/client";
import { insertKeySet, type KeySetInput } from "@server/key-sets/repo";

// Наборы ключей для тестов.

const defaults = new WeakMap<Db, Promise<string>>();

/** Новый набор для тестов. */
export async function createTestKeySet(db: Db, input: Partial<KeySetInput> = {}): Promise<string> {
  const row = await insertKeySet(db, { name: "Тестовый набор", ...input });
  return row.id;
}

/** Общий набор базы: его получает каждый вошедший через loginAs, если не задан свой. */
export function defaultTestKeySet(db: Db): Promise<string> {
  let id = defaults.get(db);
  if (!id) {
    id = createTestKeySet(db, { name: "Набор тестов по умолчанию", elevenlabsMcpMaxUsers: null });
    defaults.set(db, id);
  }
  return id;
}
