import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import type { ImageEdit } from "@/features/viewer/editor/draft";
import { attemptAfter, nextAttempt, saveGate, sendImageEdit, type SaveAttempt } from "@/features/viewer/editor/save-edit";

// «Сохранить» в редакторе (save-edit.ts): срок ответа есть в любом браузере, а повтор после сбоя, когда первое
// нажатие могло уже сохранить правку, не создаёт вторую работу молча.

const edit = (exposure: number): ImageEdit => ({ recipe: { v: 2, global: { exposure } } } as ImageEdit);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const conflict = (earlierStatus?: string) =>
  json(409, { error: "idempotency_conflict", message: "Этот ключ повтора уже занят запуском с другими параметрами", ...(earlierStatus ? { earlierStatus } : {}) });
const saved = (id: string) => json(201, { result: { id, status: "pending" } });

/** Запрос, на который сервер так и не ответил: обрывается только сигналом, как в старом Safari — с AbortError. */
const hanging = (_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });
const sentClientId = (call: unknown[]) => (JSON.parse((call[1] as RequestInit).body as string) as { clientId: string }).clientId;

afterEach(() => vi.unstubAllGlobals());

async function attemptSave(previous: SaveAttempt | null, change: ImageEdit, timeoutMs = 30_000) {
  const attempt = nextAttempt(previous, change);
  try {
    await sendImageEdit("source-1", change, attempt, timeoutMs);
    return { attempt: null, error: null };
  } catch (failure) {
    return { attempt: attemptAfter(attempt, failure), error: failure as Error };
  }
}

describe("срок ответа на «Сохранить»", () => {
  it("браузер без AbortSignal.timeout: зависший запрос обрывается по сроку понятной ошибкой", async () => {
    vi.stubGlobal("AbortSignal", Object.assign(Object.create(AbortSignal), { timeout: undefined }));
    vi.stubGlobal("fetch", vi.fn(hanging));
    const outcome = await Promise.race([attemptSave(null, edit(10), 20), new Promise<"висит">((resolve) => setTimeout(() => resolve("висит"), 500))]);
    expect(outcome).not.toBe("висит");
    expect((outcome as { error: Error }).error.message).toMatch(/^Сервер долго не отвечает/);
  });
});

describe("повтор после сбоя", () => {
  it("та же правка — тот же ключ; другая правка после понятного отказа — новый ключ", async () => {
    const fetchMock = vi.fn(async () => json(422, { error: "invalid", message: "Рамка слишком маленькая" }));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10));
    const same = await attemptSave(first.attempt, edit(10));
    await attemptSave(same.attempt, edit(20));
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("срок истёк, человек поменял правку: повтор уходит с тем же ключом — сервер не создаст вторую работу молча", async () => {
    const fetchMock = vi.fn().mockImplementationOnce(hanging).mockResolvedValueOnce(saved("edit-1"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    expect(first.error?.message).toMatch(/^Сервер долго не отвечает/);
    await attemptSave(first.attempt, edit(20));
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
  });

  it("то же после обрыва связи и ответа не целиком", async () => {
    for (const failure of [() => Promise.reject(new TypeError("Failed to fetch")), async () => new Response("{", { status: 201 })]) {
      const fetchMock = vi.fn().mockImplementationOnce(failure).mockResolvedValueOnce(saved("edit-1"));
      vi.stubGlobal("fetch", fetchMock);
      const first = await attemptSave(null, edit(10));
      await attemptSave(first.attempt, edit(20));
      const ids = fetchMock.mock.calls.map(sentClientId);
      expect(ids[1]).toBe(ids[0]);
    }
  });

  it("первое нажатие всё-таки сохранило: понятное сообщение, следующее «Сохранить» — уже новая работа", async () => {
    const fetchMock = vi.fn().mockImplementationOnce(hanging).mockResolvedValueOnce(conflict("ready")).mockResolvedValueOnce(saved("edit-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    const second = await attemptSave(first.attempt, edit(20));
    expect(second.error?.message).toMatch(/уже в ленте/);
    expect(second.error?.message).not.toMatch(/ключ/);
    const third = await attemptSave(second.attempt, edit(20));
    expect(third.error).toBeNull();
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("прошлое нажатие не сохранилось, а человек изменил правку: конфликт ключа — не «уже в ленте», а «не сохранилась»; следующее «Сохранить» — с новым ключом", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(hanging)
      .mockResolvedValueOnce(json(409, { error: "idempotency_conflict", message: "Этот ключ повтора уже занят", earlierStatus: "failed" }))
      .mockResolvedValueOnce(saved("edit-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    const second = await attemptSave(first.attempt, edit(20));
    expect(second.error?.message).toMatch(/не сохранилась/);
    expect(second.error?.message).not.toMatch(/уже в ленте/);
    const third = await attemptSave(second.attempt, edit(20));
    expect(third.error).toBeNull();
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("повтор вернул работу, которая не сохранилась, — это ошибка, а не «сохранено»; следующее «Сохранить» — с новым ключом", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(hanging)
      .mockResolvedValueOnce(json(200, { result: { id: "edit-1", status: "failed" } }))
      .mockResolvedValueOnce(saved("edit-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    const second = await attemptSave(first.attempt, edit(10));
    expect(second.error?.message).toMatch(/не сохранилась/);
    const third = await attemptSave(second.attempt, edit(10));
    expect(third.error).toBeNull();
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("прошлое нажатие ещё сохраняется: не «уже в ленте сохранено», а «ещё сохраняется»; ключ тот же, пока исход не известен", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(hanging)
      .mockResolvedValueOnce(conflict("pending"))
      .mockResolvedValueOnce(conflict("failed"))
      .mockResolvedValueOnce(saved("edit-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    const second = await attemptSave(first.attempt, edit(20));
    expect(second.error?.message).toMatch(/ещё сохраняется/);
    expect(second.error?.message).not.toMatch(/сработало/);
    const third = await attemptSave(second.attempt, edit(20));
    expect(third.error?.message).toMatch(/не сохранилась/);
    const fourth = await attemptSave(third.attempt, edit(20));
    expect(fourth.error).toBeNull();
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it("сервер не сказал, что стало с прошлым нажатием: экран не утверждает, что правка в ленте; следующее «Сохранить» — с новым ключом", async () => {
    const fetchMock = vi.fn().mockImplementationOnce(hanging).mockResolvedValueOnce(conflict()).mockResolvedValueOnce(saved("edit-2"));
    vi.stubGlobal("fetch", fetchMock);
    const first = await attemptSave(null, edit(10), 20);
    const second = await attemptSave(first.attempt, edit(20));
    expect(second.error?.message).not.toMatch(/уже в ленте|сработало/);
    expect(second.error?.message).toMatch(/могло/);
    const third = await attemptSave(second.attempt, edit(20));
    expect(third.error).toBeNull();
    const ids = fetchMock.mock.calls.map(sentClientId);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("на earlier_deleted (404) сбрасывает попытку, чтобы следующий клик создал новый clientId; обычные 422/404 оставляют попытку", () => {
    const attempt: SaveAttempt = { key: JSON.stringify(edit(10)), clientId: "old-client-id", maybeSaved: true };
    expect(attemptAfter(attempt, new ApiRequestError(404, { error: "earlier_deleted", message: "Удалено" }))).toBeNull();
    expect(attemptAfter(attempt, new ApiRequestError(404, { error: "not_found", message: "Исходник не найден" }))).toBe(attempt);
    expect(attemptAfter(attempt, new ApiRequestError(422, { error: "invalid", message: "Ошибка" }))).toBe(attempt);
  });
});

describe("блокировка «Сохранить» при ожидании AI-выделения", () => {
  it("пока ищется область выделения, кнопка заблокирована с понятной подсказкой — даже если есть другие правки или их ещё нет", () => {
    expect(saveGate({ nothingToSave: false, saving: false, waitsFont: false, waitsAreas: true })).toEqual({
      disabled: true,
      tip: "Подождите: ищется область выделения",
    });
    expect(saveGate({ nothingToSave: true, saving: false, waitsFont: false, waitsAreas: true })).toEqual({
      disabled: true,
      tip: "Подождите: ищется область выделения",
    });
  });

  it("без ожидания областей сохраняет прежнюю логику для пустого черновика, шрифта и готовой правки", () => {
    expect(saveGate({ nothingToSave: true, saving: false, waitsFont: false, waitsAreas: false })).toEqual({
      disabled: true,
      tip: "Пока ничего не изменено",
    });
    expect(saveGate({ nothingToSave: false, saving: false, waitsFont: true, waitsAreas: false })).toEqual({
      disabled: true,
      tip: "Подождите: загружается шрифт подписей",
    });
    expect(saveGate({ nothingToSave: false, saving: false, waitsFont: false, waitsAreas: false })).toEqual({
      disabled: false,
      tip: "Появится в ленте новой работой, исходная останется",
    });
  });
});
