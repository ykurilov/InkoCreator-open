import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REFERENCES_PER_REMOVAL } from "@shared/api/references";
import { removeUploaded, restoreUploaded, uploadedKey } from "@/features/references/remove-uploaded";

// Уборка «Загруженных» без браузера: сервер берёт не больше 100 id за запрос — отмеченное любой длины уходит пачками.

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ids = Array.from({ length: 2 * REFERENCES_PER_REMOVAL + 5 }, (_, n) => id(n + 1));

/** Сервер-подделка: отвечает теми id, что пришли, под ключом `key`. */
const echo = (key: "removed" | "restored") =>
  vi.fn(async (_path: string, init: RequestInit) => {
    const sent = (JSON.parse(String(init.body)) as { ids: string[] }).ids;
    return new Response(JSON.stringify({ [key]: sent }), { status: 200, headers: { "content-type": "application/json" } });
  });

const sentBatches = (fetch: ReturnType<typeof echo>) => fetch.mock.calls.map(([, init]) => (JSON.parse(String(init.body)) as { ids: string[] }).ids);

afterEach(() => vi.unstubAllGlobals());

describe("removeUploaded / restoreUploaded", () => {
  it("205 отмеченных — три запроса по 100, 100 и 5; в ответе все убранные", async () => {
    const fetch = echo("removed");
    vi.stubGlobal("fetch", fetch);
    expect(await removeUploaded(new QueryClient(), ids)).toEqual({ removed: ids });
    expect(sentBatches(fetch).map((batch) => batch.length)).toEqual([100, 100, 5]);
    expect(sentBatches(fetch).flat()).toEqual(ids);
    expect(fetch.mock.calls.every(([path]) => path === "/api/references/remove")).toBe(true);
  });

  it("«Вернуть» тоже пачками по 100", async () => {
    const fetch = echo("restored");
    vi.stubGlobal("fetch", fetch);
    await restoreUploaded(new QueryClient(), ids);
    expect(sentBatches(fetch).map((batch) => batch.length)).toEqual([100, 100, 5]);
    expect(fetch.mock.calls.every(([path]) => path === "/api/references/restore")).toBe(true);
  });

  it("запоздалый ответ списка, начатый до удаления, не возвращает убранное", async () => {
    vi.stubGlobal("fetch", echo("removed"));
    const client = new QueryClient();
    const list = (...items: string[]) => ({ pages: [{ items: items.map((item) => ({ id: item })) }], pageParams: [null] });
    client.setQueryData(uploadedKey, list(id(1), id(2)));
    let answer!: () => void;
    const late = client
      .fetchQuery({ queryKey: uploadedKey, queryFn: () => new Promise((resolve) => (answer = () => resolve(list(id(1), id(2))))) })
      .catch(() => undefined);
    await removeUploaded(client, [id(1)]);
    answer?.();
    await late;
    const data = client.getQueryData<ReturnType<typeof list>>(uploadedKey);
    expect(data?.pages[0]?.items.map((item) => item.id)).toEqual([id(2)]);
  });

  it("упала не первая пачка — не исключение: «Вернуть» получит все отмеченные, ошибка — для подсказки", async () => {
    const answered = echo("removed");
    const fetch = vi.fn(async (path: string, init: RequestInit) =>
      answered.mock.calls.length < 1 ? answered(path, init) : Promise.reject(new TypeError("Failed to fetch")),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await removeUploaded(new QueryClient(), ids);
    expect(result.removed).toEqual(ids);
    expect(result.error).toBeInstanceOf(Error);
  });

  it("«Вернуть» сервер выполнил, а ответ потерялся: список всё равно сверяется с сервером", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const client = new QueryClient();
    client.setQueryData(uploadedKey, { pages: [], pageParams: [] });
    await expect(restoreUploaded(client, [id(1)])).rejects.toThrow();
    expect(client.getQueryState(uploadedKey)?.isInvalidated).toBe(true);
  });

  it("сбой уборки: убранное встаёт на свои места, догруженные страницы и курсоры на месте", async () => {
    let answer!: () => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((_, reject) => (answer = () => reject(new TypeError("Failed to fetch"))))));
    const client = new QueryClient();
    const page = (cursor: string | null, ...items: number[]) => ({ items: items.map((n) => ({ id: id(n) })), nextCursor: cursor });
    client.setQueryData(uploadedKey, { pages: [page("c1", 1, 2, 3)], pageParams: [null] });
    const removing = removeUploaded(client, [id(2)]);
    await vi.waitFor(() => expect(answer).toBeDefined());
    // Пока шла уборка, догрузили вторую страницу и сверху встала новая загрузка.
    client.setQueryData(uploadedKey, { pages: [page("c1", 9, 1, 3), page("c2", 4, 5)], pageParams: [null, "c1"] });
    answer();
    expect((await removing).error).toBeInstanceOf(Error);
    const data = client.getQueryData<{ pages: ReturnType<typeof page>[]; pageParams: unknown[] }>(uploadedKey);
    expect(data?.pages.map((p) => p.items.map((item) => item.id))).toEqual([[id(9), id(1), id(2), id(3)], [id(4), id(5)]]);
    expect(data?.pages.map((p) => p.nextCursor)).toEqual(["c1", "c2"]);
    expect(data?.pageParams).toEqual([null, "c1"]);
  });
});
