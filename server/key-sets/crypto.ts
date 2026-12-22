// Шифрование ключей поставщиков AES-256-GCM с AAD «набор:колонка».
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const VERSION = "v1";
const TAG_BYTES = 16;
const MASK_TAIL_FROM = 20;

export type KeyCipher = { seal(plain: string, aad: string): string; open(sealed: string, aad: string): string };
export const keyPlace = (keySetId: string, column: string) => `${keySetId}:${column}`;

export function encryptionKeyFrom(value: string): Buffer {
  const text = value.trim();
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, "hex");
  const decoded = Buffer.from(text, "base64");
  if (decoded.length === 32) return decoded;
  throw new Error("APP_ENCRYPTION_KEY: нужно 32 байта — 64 hex-знака или base64");
}

export const developmentEncryptionKey = (): Buffer => createHash("sha256").update("inkocreator-development-key-sets").digest();

export function createKeyCipher(key: Buffer): KeyCipher {
  if (key.length !== 32) throw new Error("мастер-ключ должен быть 32 байта");
  return {
    seal(plain, aad) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return [VERSION, iv.toString("base64url"), body.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
    },
    open(sealed, aad) {
      const [version, iv, body, tag] = sealed.split(".");
      if (version !== VERSION || !iv || body === undefined || !tag) throw new Error("неизвестный формат шифротекста");
      const authTag = Buffer.from(tag, "base64url");
      if (authTag.length !== TAG_BYTES) throw new Error("неверная длина метки шифротекста");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    },
  };
}

export const maskSecret = (value: string | null | undefined): string | null =>
  value == null ? null : value.length >= MASK_TAIL_FROM ? `••••${value.slice(-4)}` : "••••";
