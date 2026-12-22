import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  forgetSplitAttempt,
  loadSplitAttempt,
  saveSplitAttempt,
  splitAttempt,
  splitAttempts,
  type SplitAttemptInput,
} from "@/features/admin/split-attempt";

// Форма «Разделить лимит поровну»: повтор после потери ответа, закрытия диалога или перезагрузки
// уходит с тем же clientId, а смена параметров или получателей создаёт новый.

describe("splitAttempt", () => {
  const input: SplitAttemptInput = {
    keySetId: "ks-1",
    totalCredits: 10000,
    expiresAt: "2027-01-31T20:59:59.999Z",
    reason: "Январский лимит",
    expectedUserIds: ["u-1", "u-2"],
  };

  it("повтор с теми же параметрами и получателями возвращает тот же clientId", () => {
    const first = splitAttempt(null, input);
    expect(splitAttempt(first, { ...input, expectedUserIds: ["u-1", "u-2"] }).clientId).toBe(first.clientId);
  });

  it("изменение суммы, срока, комментария, набора или состава получателей создаёт новый clientId", () => {
    const first = splitAttempt(null, input);
    expect(splitAttempt(first, { ...input, totalCredits: 10001 }).clientId).not.toBe(first.clientId);
    expect(splitAttempt(first, { ...input, expiresAt: null }).clientId).not.toBe(first.clientId);
    expect(splitAttempt(first, { ...input, reason: "Другой комментарий" }).clientId).not.toBe(first.clientId);
    expect(splitAttempt(first, { ...input, keySetId: "ks-2" }).clientId).not.toBe(first.clientId);
    expect(splitAttempt(first, { ...input, expectedUserIds: ["u-1", "u-3"] }).clientId).not.toBe(first.clientId);
    // Порядок получателей тоже важен (при нечётной сумме второй получает остаток).
    expect(splitAttempt(first, { ...input, expectedUserIds: ["u-2", "u-1"] }).clientId).not.toBe(first.clientId);
  });

  it("после сброса прошлой попытки создаётся новый clientId", () => {
    const first = splitAttempt(null, input);
    expect(splitAttempt(null, input).clientId).not.toBe(first.clientId);
  });
});

describe("хранение попытки деления лимита в sessionStorage", () => {
  const input: SplitAttemptInput = {
    keySetId: "ks-1",
    totalCredits: 10000,
    expiresAt: null,
    reason: null,
    expectedUserIds: ["u-1", "u-2"],
  };

  const memory = () => {
    const items = new Map<string, string>();
    return {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
  };

  it("после закрытия диалога или перезагрузки (новый экземпляр splitAttempts) сохраняет тот же clientId по keySetId", () => {
    const storage = memory();
    const firstDialog = splitAttempts(storage);
    const first = firstDialog.next(input);

    // Имитация потери ответа, закрытия диалога и повторного открытия.
    const secondDialog = splitAttempts(storage);
    expect(secondDialog.next(input).clientId).toBe(first.clientId);
    // У другого набора ключей своей попытки нет.
    expect(loadSplitAttempt(storage, "ks-2")).toBeNull();

    // После подтверждённого ответа попытка сбрасывается.
    secondDialog.forget("ks-1");
    expect(loadSplitAttempt(storage, "ks-1")).toBeNull();
    expect(splitAttempts(storage).next(input).clientId).not.toBe(first.clientId);
  });

  it("сетевая ошибка сохраняет clientId, а 409 сбрасывает попытку в памяти и хранилище", () => {
    const storage = memory();
    const attempts = splitAttempts(storage);
    const first = attempts.next(input);

    attempts.failed("ks-1", new TypeError("Failed to fetch"));
    expect(attempts.next(input).clientId).toBe(first.clientId);
    expect(loadSplitAttempt(storage, "ks-1")?.clientId).toBe(first.clientId);

    attempts.failed("ks-1", new ApiRequestError(409, { error: "conflict", message: "Состав изменился" }));
    expect(loadSplitAttempt(storage, "ks-1")).toBeNull();
    expect(attempts.next(input).clientId).not.toBe(first.clientId);
  });

  it("испорченная запись или переполненное хранилище не ломают работу в памяти", () => {
    const storage = memory();
    storage.setItem("inko.admin.split-attempt.ks-1", "{broken");
    expect(loadSplitAttempt(storage, "ks-1")).toBeNull();

    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    const attempts = splitAttempts(full);
    const first = attempts.next(input);
    expect(attempts.next(input).clientId).toBe(first.clientId);
    expect(() => saveSplitAttempt(full, "ks-1", first)).not.toThrow();
    expect(() => forgetSplitAttempt(full, "ks-1")).not.toThrow();
    attempts.forget("ks-1");
    expect(attempts.next(input).clientId).not.toBe(first.clientId);
  });
});
