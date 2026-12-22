import { afterEach, describe, expect, it, vi } from "vitest";

// Запрос «заранее» (наведение, подготовка раздела) молча сдаётся при 401: человек ничего не нажимал, поэтому его нельзя
// увести на вход, перезагрузить страницу или проверять вход. Обычный api делает всё это (tests/unit/api-session.test.ts).

const loadUser = vi.fn();
vi.mock("@/lib/auth-client", () => ({ loadUser: (...args: unknown[]) => loadUser(...args), loginUrl: () => "/api/auth/login?next=%2F" }));

const unauthenticated = () =>
  new Response(JSON.stringify({ error: "unauthenticated", message: "Нужно войти" }), { status: 401, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.unstubAllGlobals();
  loadUser.mockReset();
  vi.resetModules();
});

describe("запрос заранее", () => {
  it("401 — тихая ошибка: вход не проверяется, на вход не уводит, страница не перезагружается, запрос не повторяется", async () => {
    const assign = vi.fn();
    const reload = vi.fn();
    vi.stubGlobal("location", { assign, reload, pathname: "/", search: "" });
    const fetchMock = vi.fn(async () => unauthenticated());
    vi.stubGlobal("fetch", fetchMock);
    const { quietApi, ApiRequestError } = await import("@/lib/api");
    const failure = await quietApi("/api/generations/g1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiRequestError);
    expect((failure as { status: number }).status).toBe(401);
    expect(loadUser).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("успешный ответ отдаёт данные, а сигнал доходит до запроса (чтобы уход мыши мог его отменить)", async () => {
    const fetchMock = vi.fn(async (_path: string, _init: RequestInit) => new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { quietApi } = await import("@/lib/api");
    const controller = new AbortController();
    expect(await quietApi("/api/help/lessons", { signal: controller.signal })).toEqual({ ok: 1 });
    expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
  });

  it("обычный api на 401 по-прежнему проверяет вход — поведение кнопок не изменилось", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), { status: 200 })));
    loadUser.mockResolvedValue({ id: "anna", roles: [] });
    const { api } = await import("@/lib/api");
    expect(await api("/api/feed")).toEqual({ ok: 1 });
    expect(loadUser).toHaveBeenCalledTimes(1);
  });
});
