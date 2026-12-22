import { describe, expect, it } from "vitest";
import { createKeyCipher, encryptionKeyFrom, maskSecret } from "@server/key-sets/crypto.ts";

const MASTER = "a".repeat(64);

describe("шифрование ключей наборов", () => {
  it("расшифровывает то, что зашифровал, а шифротекст не содержит ключа", () => {
    const cipher = createKeyCipher(encryptionKeyFrom(MASTER));
    const sealed = cipher.seal("sk_live_secret_value_1234", "a:b");
    expect(sealed).not.toContain("sk_live_secret_value_1234");
    expect(cipher.open(sealed, "a:b")).toBe("sk_live_secret_value_1234");
  });

  it("каждое шифрование своё (случайный вектор)", () => {
    const cipher = createKeyCipher(encryptionKeyFrom(MASTER));
    expect(cipher.seal("same", "a:b")).not.toBe(cipher.seal("same", "a:b"));
  });

  it("подменённый шифротекст и чужой мастер-ключ не открываются", () => {
    const cipher = createKeyCipher(encryptionKeyFrom(MASTER));
    const sealed = cipher.seal("value", "a:b");
    const parts = sealed.split(".");
    const body = Buffer.from(parts[2]!, "base64url");
    body[0] = body[0]! ^ 1;
    const tampered = [parts[0], parts[1], body.toString("base64url"), parts[3]].join(".");
    expect(() => cipher.open(tampered, "a:b")).toThrow();
    expect(() => createKeyCipher(encryptionKeyFrom("b".repeat(64))).open(sealed, "a:b")).toThrow();
  });

  it("мастер-ключ: 64 шестнадцатеричных знака или base64 на 32 байта, иначе ошибка", () => {
    expect(encryptionKeyFrom(MASTER)).toHaveLength(32);
    expect(encryptionKeyFrom(Buffer.alloc(32, 7).toString("base64"))).toHaveLength(32);
    expect(() => encryptionKeyFrom("short")).toThrow();
  });
});

describe("маска ключа", () => {
  it("последние 4 знака — только у ключа от 20 знаков, короче — одни точки", () => {
    expect(maskSecret("sk_abcdef1234567890wxyz")).toBe("••••wxyz");
    expect(maskSecret("sk_abcdef123456")).toBe("••••");
    expect(maskSecret("abc")).toBe("••••");
    expect(maskSecret(null)).toBeNull();
  });
});

describe("привязка шифротекста и метка", () => {
  const AAD = "set-1:runware_key";
  it("шифротекст открывается только со своими набором и колонкой", () => {
    const cipher = createKeyCipher(encryptionKeyFrom(MASTER));
    const sealed = cipher.seal("value", AAD);
    expect(cipher.open(sealed, AAD)).toBe("value");
    expect(() => cipher.open(sealed, "set-2:runware_key")).toThrow();
    expect(() => cipher.open(sealed, "set-1:elevenlabs_key")).toThrow();
  });

  it("укороченная метка не принимается", () => {
    const cipher = createKeyCipher(encryptionKeyFrom(MASTER));
    const parts = cipher.seal("value", AAD).split(".");
    const short = Buffer.from(parts[3]!, "base64url").subarray(0, 4).toString("base64url");
    expect(() => cipher.open([parts[0], parts[1], parts[2], short].join("."), AAD)).toThrow(/метк/);
  });
});
