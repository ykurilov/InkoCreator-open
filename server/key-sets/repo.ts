// Хранилище наборов ключей ElevenLabs MCP: шифрование/расшифровка токена шлюза и проекция для админки.
import { desc, eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Db, Tx } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { keySets } from "../db/schema.ts";
import { createKeyCipher, keyPlace, type KeyCipher } from "./crypto.ts";

export type KeySetRow = typeof keySets.$inferSelect;
export type KeySetSecrets = {
  id: string;
  name: string;
  enabled: boolean;
  archived: boolean;
  elevenlabsMcpProfileId: string | null;
  elevenlabsMcpUrl: string | null;
  elevenlabsMcpToken: string | null;
  elevenlabsMcpMaxUsers: number | null;
  updatedAt: Date;
};
export type PublicKeySet = {
  id: string;
  name: string;
  note: string;
  enabled: boolean;
  archived: boolean;
  elevenlabsMcpProfileId: string | null;
  elevenlabsMcpConnected: boolean;
  elevenlabsMcpConnectedAt: string | null;
  elevenlabsMcpProxyExitIp: string | null;
  elevenlabsMcpProxyCountry: string | null;
  elevenlabsMcpMaxUsers: number | null;
  elevenlabsMcpLastStatus: string | null;
  elevenlabsMcpLastError: string | null;
  elevenlabsMcpCheckedAt: string | null;
  keyUnreadable: boolean;
  createdAt: string;
  updatedAt: string;
};
export type KeySetInput = {
  name: string;
  note?: string;
  enabled?: boolean;
  elevenlabsMcpMaxUsers?: number | null;
};

const SECRET_COLUMNS = {
  elevenlabsMcpToken: "elevenlabs_mcp_token",
} as const;
type SecretColumn = keyof typeof SECRET_COLUMNS;

export class UnreadableKeySetError extends Error {
  constructor(readonly keySetId: string, readonly column: SecretColumn, cause: unknown) {
    super(`ключ ${SECRET_COLUMNS[column]} набора ${keySetId} не расшифровывается`, { cause });
    this.name = "UnreadableKeySetError";
  }
}

function openColumn(cipher: KeyCipher, row: KeySetRow, column: SecretColumn): string | null {
  const sealed = row[column];
  if (sealed === null) return null;
  try {
    return cipher.open(sealed, keyPlace(row.id, SECRET_COLUMNS[column]));
  } catch (error) {
    throw new UnreadableKeySetError(row.id, column, error);
  }
}

const ciphers = new WeakMap<Buffer, KeyCipher>();
export function cipherOf(config: Pick<Config, "encryptionKey">): KeyCipher {
  let cipher = ciphers.get(config.encryptionKey);
  if (!cipher) ciphers.set(config.encryptionKey, (cipher = createKeyCipher(config.encryptionKey)));
  return cipher;
}

export function secretsOf(cipher: KeyCipher, row: KeySetRow): KeySetSecrets {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    archived: row.archivedAt !== null,
    elevenlabsMcpProfileId: row.elevenlabsMcpProfileId,
    elevenlabsMcpUrl: row.elevenlabsMcpUrl,
    elevenlabsMcpToken: openColumn(cipher, row, "elevenlabsMcpToken"),
    elevenlabsMcpMaxUsers: row.elevenlabsMcpMaxUsers,
    updatedAt: row.updatedAt,
  };
}

export const sealMcpToken = (cipher: KeyCipher, keySetId: string, token: string) =>
  cipher.seal(token.trim(), keyPlace(keySetId, SECRET_COLUMNS.elevenlabsMcpToken));

export function readableKey(cipher: KeyCipher, row: KeySetRow, column: SecretColumn): { value: string | null; unreadable: boolean } {
  try {
    return { value: openColumn(cipher, row, column), unreadable: false };
  } catch (error) {
    if (error instanceof UnreadableKeySetError) return { value: null, unreadable: true };
    throw error;
  }
}

export function publicKeySet(cipher: KeyCipher, row: KeySetRow): PublicKeySet {
  const mcpToken = readableKey(cipher, row, "elevenlabsMcpToken");
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    enabled: row.enabled,
    archived: row.archivedAt !== null,
    elevenlabsMcpProfileId: row.elevenlabsMcpProfileId,
    elevenlabsMcpConnected: row.elevenlabsMcpUrl !== null && mcpToken.value !== null && !mcpToken.unreadable,
    elevenlabsMcpConnectedAt: row.elevenlabsMcpConnectedAt?.toISOString() ?? null,
    elevenlabsMcpProxyExitIp: row.elevenlabsMcpProxyExitIp,
    elevenlabsMcpProxyCountry: row.elevenlabsMcpProxyCountry,
    elevenlabsMcpMaxUsers: row.elevenlabsMcpMaxUsers,
    elevenlabsMcpLastStatus: row.elevenlabsMcpLastStatus,
    elevenlabsMcpLastError: row.elevenlabsMcpLastError,
    elevenlabsMcpCheckedAt: row.elevenlabsMcpCheckedAt?.toISOString() ?? null,
    keyUnreadable: mcpToken.unreadable,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const keySetRow = async (db: Db, id: string) => (await db.select().from(keySets).where(eq(keySets.id, id)))[0];
export const lockKeySet = async (tx: Tx, id: string) => (await tx.select().from(keySets).where(eq(keySets.id, id)).for("update"))[0];
export const keySetRows = (db: Db) => db.select().from(keySets).orderBy(desc(keySets.createdAt));

export function keySetFields(input: Partial<KeySetInput>) {
  return {
    ...(input.name !== undefined && { name: input.name.trim() }),
    ...(input.note !== undefined && { note: input.note }),
    ...(input.enabled !== undefined && { enabled: input.enabled }),
    ...(input.elevenlabsMcpMaxUsers !== undefined && { elevenlabsMcpMaxUsers: input.elevenlabsMcpMaxUsers }),
  };
}

export async function insertKeySet(db: Db, input: KeySetInput): Promise<KeySetRow> {
  const id = newId();
  const [row] = await db
    .insert(keySets)
    .values({
      id,
      name: input.name.trim(),
      ...keySetFields(input),
      elevenlabsMode: "mcp",
      elevenlabsMcpMaxUsers: input.elevenlabsMcpMaxUsers === undefined ? 2 : input.elevenlabsMcpMaxUsers,
    })
    .returning();
  return row!;
}
