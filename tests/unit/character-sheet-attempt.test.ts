import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { ApiRequestError, IncompleteResponseError } from "@/lib/api";
import { queryKeys } from "@/lib/bootstrap";
import {
  clearSheetAttempt,
  nextSheetAttempt,
  rememberSheetAttempt,
  resolveSheetAttempt,
  SHEET_PENDING_MAX,
  SHEET_PENDING_TTL_MS,
  sheetAttemptKey,
  shouldResetSheetClientId,
} from "@/features/references/character-sheet";

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    storage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("клиентская попытка создания карты персонажа (clientId)", () => {
  it("сохраняет стабильный clientId для тех же фото и имени и выдаёт новый при их изменении", () => {
    let seq = 0;
    const newId = () => `id-${++seq}`;
    const key1 = sheetAttemptKey(["f1", "f2"], "b1", "Рио");
    const first = nextSheetAttempt(null, key1, newId);
    expect(first.clientId).toBe("id-1");

    // Повтор с теми же параметрами возвращает тот же clientId.
    const same = nextSheetAttempt(first, key1, newId);
    expect(same).toBe(first);
    expect(same.clientId).toBe("id-1");

    // Смена имени — новый clientId.
    const renamed = nextSheetAttempt(first, sheetAttemptKey(["f1", "f2"], "b1", "Марк"), newId);
    expect(renamed.clientId).toBe("id-2");

    // Смена фото — новый clientId.
    const changedPhoto = nextSheetAttempt(renamed, sheetAttemptKey(["f1", "f3"], "b1", "Марк"), newId);
    expect(changedPhoto.clientId).toBe("id-3");

    // Смена фото «В рост» — новый clientId.
    const changedBody = nextSheetAttempt(changedPhoto, sheetAttemptKey(["f1", "f3"], "b2", "Марк"), newId);
    expect(changedBody.clientId).toBe("id-4");
  });

  it("сохраняет clientId при сетевой ошибке, таймауте, 5xx и 409 in_progress", () => {
    expect(shouldResetSheetClientId(new TypeError("Failed to fetch"))).toBe(false);
    expect(shouldResetSheetClientId(new IncompleteResponseError())).toBe(false);
    expect(shouldResetSheetClientId(new DOMException("Aborted", "AbortError"))).toBe(false);
    expect(shouldResetSheetClientId(new ApiRequestError(500, { error: "internal", message: "boom" }))).toBe(false);
    expect(shouldResetSheetClientId(new ApiRequestError(502, { error: "bad_gateway", message: "gateway" }))).toBe(false);
    expect(shouldResetSheetClientId(new ApiRequestError(503, { error: "unavailable", message: "down" }))).toBe(false);
    expect(shouldResetSheetClientId(new ApiRequestError(504, { error: "timeout", message: "timeout" }))).toBe(false);
    expect(shouldResetSheetClientId(new ApiRequestError(409, { error: "in_progress", message: "still building" }))).toBe(false);
  });

  it("сбрасывает clientId при подтверждённом терминальном 4xx отказе (кроме in_progress)", () => {
    for (const [status, error] of [
      [404, "not_found"],
      [404, "earlier_deleted"],
      [409, "idempotency_conflict"],
      [422, "no_face"],
      [422, "not_image"],
      [422, "invalid"],
      [429, "rate_limited"],
    ] as const) {
      expect(shouldResetSheetClientId(new ApiRequestError(status, { error, message: "err" })), `${status} ${error}`).toBe(true);
    }
  });

  it("F10 + F14: сохраняет clientId в sessionStorage по пользователю и ключу, переживает закрытие диалога и возврат имени/фото, очищается при успехе/4xx", () => {
    const { storage, data } = createMemoryStorage();
    vi.stubGlobal("sessionStorage", storage);

    const client = new QueryClient();
    client.setQueryData(queryKeys.user, { id: "user-1" });
    const otherUser = new QueryClient();
    otherUser.setQueryData(queryKeys.bootstrap, { user: { id: "user-2" } });

    let seq = 0;
    const newId = () => `sheet-id-${++seq}`;
    const key1 = sheetAttemptKey(["f1", "f2"], "b1", "Рио");
    const t0 = 1_000_000;

    // 1. Первая попытка кладёт clientId в sessionStorage до POST.
    const first = resolveSheetAttempt(client, null, key1, newId, t0);
    expect(first.clientId).toBe("sheet-id-1");
    expect(data.size).toBe(1);

    // 2. Временное изменение имени/фото и возврат обратно (или закрытие и повторное открытие диалога с current = null) сохраняют тот же clientId.
    const afterReopen = resolveSheetAttempt(client, null, key1, newId, t0 + 1000);
    expect(afterReopen.clientId).toBe("sheet-id-1");

    // 3. Другой пользователь не видит чужой clientId.
    const forOther = resolveSheetAttempt(otherUser, null, key1, newId, t0 + 1000);
    expect(forOther.clientId).toBe("sheet-id-2");

    // 4. Очистка при успехе или терминальном 4xx удаляет запись; следующая попытка получает новый clientId.
    clearSheetAttempt(client, first, t0 + 2000);
    const afterClear = resolveSheetAttempt(client, null, key1, newId, t0 + 3000);
    expect(afterClear.clientId).toBe("sheet-id-3");
  });

  it("F14: уважает TTL (15 мин) и лимит записей (5) в sessionStorage, вытесняя самые старые по времени", () => {
    const { storage } = createMemoryStorage();
    vi.stubGlobal("sessionStorage", storage);

    const client = new QueryClient();
    client.setQueryData(queryKeys.user, { id: "user-ttl" });

    let seq = 0;
    const newId = () => `id-${++seq}`;
    const t0 = 2_000_000;

    expect(SHEET_PENDING_TTL_MS).toBe(15 * 60_000);
    expect(SHEET_PENDING_MAX).toBe(5);

    const attempts = [];
    for (let i = 0; i < SHEET_PENDING_MAX + 2; i += 1) {
      const key = sheetAttemptKey([`f-${i}`], "b1", `Имя ${i}`);
      attempts.push(resolveSheetAttempt(client, null, key, newId, t0 + i * 1000));
    }

    // Самые старые (0 и 1) вытеснены, свежий последний остался.
    const retriedOldest = resolveSheetAttempt(client, null, attempts[0]!.key, newId, t0 + 10_000);
    expect(retriedOldest.clientId).not.toBe(attempts[0]!.clientId);

    const last = attempts[attempts.length - 1]!;
    rememberSheetAttempt(client, last, t0 + 10_000);
    const retriedFresh = resolveSheetAttempt(client, null, last.key, newId, t0 + 11_000);
    expect(retriedFresh.clientId).toBe(last.clientId);

    // После истечения TTL запись протухает и выдаётся новый clientId.
    const afterTtl = resolveSheetAttempt(client, null, last.key, newId, t0 + 11_000 + SHEET_PENDING_TTL_MS + 1);
    expect(afterTtl.clientId).not.toBe(last.clientId);
  });
});
