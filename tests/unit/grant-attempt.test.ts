import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { forgetGrantAttempt, grantAttempt, grantAttempts, loadGrantAttempt, saveGrantAttempt } from "@/features/admin/grant-attempt";

// Форма «Начислить» в админке: повтор после оборванного ответа не начисляет второй раз (аудит 31).

describe("номер отправки начисления", () => {
  const input = { userId: "user-1", amount: 500, reason: "компенсация" };

  it("повтор той же суммы и причины — тот же clientId: сервер узнает повтор", () => {
    const first = grantAttempt(null, input);
    expect(grantAttempt(first, { ...input }).clientId).toBe(first.clientId);
  });

  it("другая сумма, причина или человек — новый clientId", () => {
    const first = grantAttempt(null, input);
    expect(grantAttempt(first, { ...input, amount: 501 }).clientId).not.toBe(first.clientId);
    expect(grantAttempt(first, { ...input, reason: "другая" }).clientId).not.toBe(first.clientId);
    expect(grantAttempt(first, { ...input, userId: "user-2" }).clientId).not.toBe(first.clientId);
  });

  it("после успешного начисления (прошлой отправки нет) — новый clientId", () => {
    const first = grantAttempt(null, input);
    expect(grantAttempt(null, input).clientId).not.toBe(first.clientId);
  });
});

describe("попытка начисления хранится в вкладке у своего человека (аудит 32)", () => {
  const input = { userId: "user-1", amount: 500, reason: "компенсация" };
  const memory = () => {
    const items = new Map<string, string>();
    return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  };

  it("после перезагрузки и возврата к человеку — тот же clientId; у другого человека её нет; после успеха — забыта", () => {
    const storage = memory();
    const first = grantAttempt(loadGrantAttempt(storage, "user-1"), input);
    saveGrantAttempt(storage, "user-1", first);
    expect(loadGrantAttempt(storage, "user-2")).toBeNull();
    expect(grantAttempt(loadGrantAttempt(storage, "user-1"), input).clientId).toBe(first.clientId);
    forgetGrantAttempt(storage, "user-1");
    expect(loadGrantAttempt(storage, "user-1")).toBeNull();
  });

  it("испорченная запись или хранилище недоступно — как будто попытки не было", () => {
    const storage = memory();
    storage.setItem("inko.admin.grant-attempt.user-1", "{не json");
    expect(loadGrantAttempt(storage, "user-1")).toBeNull();
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
    expect(loadGrantAttempt(broken, "user-1")).toBeNull();
    expect(() => saveGrantAttempt(broken, "user-1", grantAttempt(null, input))).not.toThrow();
    expect(() => forgetGrantAttempt(broken, "user-1")).not.toThrow();
  });
});

describe("попытки формы «Начислить» (аудит 33, G)", () => {
  const input = { userId: "user-1", amount: 500, reason: "компенсация" };

  it("хранилище не записывает (переполнено) — повтор, пока открыта форма, уходит с тем же clientId", () => {
    const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => undefined };
    const attempts = grantAttempts(full);
    const first = attempts.next(input);
    expect(attempts.next(input).clientId).toBe(first.clientId);
    attempts.forget("user-1");
    expect(attempts.next(input).clientId).not.toBe(first.clientId);
  });
});

describe("номер занят другим начислением (аудит 34, R10)", () => {
  const input = { userId: "user-1", amount: 500, reason: "компенсация" };

  it("сервер ответил 409 — попытка забыта: после «обновите страницу» уходит новый clientId; оборванный ответ — номер тот же", () => {
    const attempts = grantAttempts({ getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    const first = attempts.next(input);
    attempts.failed("user-1", new TypeError("Failed to fetch"));
    expect(attempts.next(input).clientId).toBe(first.clientId);
    attempts.failed("user-1", new ApiRequestError(409, { error: "conflict", message: "Этот номер начисления уже занят другим начислением: обновите страницу" }));
    expect(attempts.next(input).clientId).not.toBe(first.clientId);
  });
});
