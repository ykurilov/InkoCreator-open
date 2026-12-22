import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "@server/access/passwords";

// Пароли: scrypt с солью, сравнение за постоянное время, параметры записаны в самом хеше.

describe("хеширование паролей", () => {
  it("верный пароль подходит, неверный — нет", async () => {
    const stored = await hashPassword("correct horse battery");
    expect(await verifyPassword("correct horse battery", stored)).toBe(true);
    expect(await verifyPassword("correct horse batterY", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("соль своя у каждого хеша: один пароль даёт разные записи", async () => {
    const first = await hashPassword("same-password");
    const second = await hashPassword("same-password");
    expect(first).not.toBe(second);
    expect(await verifyPassword("same-password", first)).toBe(true);
    expect(await verifyPassword("same-password", second)).toBe(true);
  });

  it("запись не содержит пароля и начинается с названия алгоритма", async () => {
    const stored = await hashPassword("visible-secret");
    expect(stored.startsWith("scrypt$")).toBe(true);
    expect(stored).not.toContain("visible-secret");
  });

  it("нет хеша или он испорчен — пароль не подходит, без исключения", async () => {
    expect(await verifyPassword("anything", null)).toBe(false);
    expect(await verifyPassword("anything", "")).toBe(false);
    expect(await verifyPassword("anything", "scrypt$broken")).toBe(false);
    expect(await verifyPassword("anything", "bcrypt$1$2$3$4$5")).toBe(false);
  });
});
