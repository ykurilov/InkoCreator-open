import { afterEach, describe, expect, it, vi } from "vitest";

// Сессия кончилась посреди работы: не «Нужно войти» на каждой кнопке,
// а форма входа на этой же странице. Черновик промпта при этом остаётся.

const loadUser = vi.fn();
vi.mock("@/lib/auth-client", () => ({ loadUser: (...args: unknown[]) => loadUser(...args), loginUrl: () => "/api/auth/login?next=%2F" }));

const unauthenticated = () =>
  new Response(JSON.stringify({ error: "unauthenticated", message: "Нужно войти" }), { status: 401, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.unstubAllGlobals();
  loadUser.mockReset();
});

describe("истёкшая сессия", () => {
  it("вход не вернулся — уводит на вход и не отвечает кнопке ошибкой; черновик промпта цел", async () => {
    vi.resetModules();
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
      removeItem: (key: string) => void saved.delete(key),
      get length() {
        return saved.size;
      },
      key: (index: number) => [...saved.keys()][index] ?? null,
    });
    const assign = vi.fn();
    vi.stubGlobal("location", { assign, pathname: "/", search: "" });
    vi.stubGlobal("fetch", vi.fn(async () => unauthenticated()));
    loadUser.mockResolvedValue(null);
    const { promptBar } = await import("@/features/prompt-bar/store");
    const { api } = await import("@/lib/api");
    promptBar.setUser("anna");
    promptBar.setPrompt("кот на подоконнике");
    const before = [...saved.entries()];

    let settled = false;
    void api("/api/feed").then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/api/auth/login?next=%2F"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect([...saved.entries()]).toEqual(before);
  });

  it("вход вернулся — повторяет запрос", async () => {
    vi.resetModules();
    const fetchMock = vi.fn().mockResolvedValueOnce(unauthenticated()).mockResolvedValueOnce(new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    loadUser.mockResolvedValue({ id: "anna", roles: [] });
    const { api } = await import("@/lib/api");
    expect(await api("/api/feed")).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("проверку входа не удалось сделать — не «Нужно войти», а «Вход сейчас не работает»", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => unauthenticated()));
    loadUser.mockRejectedValue(new Error("Сервис входа временно недоступен. Попробуйте ещё раз."));
    const { api } = await import("@/lib/api");
    await expect(api("/api/feed")).rejects.toMatchObject({ status: 503, message: "Вход сейчас не работает. Попробуйте через минуту" });
  });

  it("вход вернулся другим аккаунтом — студия перезагружается, запрос от чужого имени не повторяется", async () => {
    vi.resetModules();
    const fetchMock = vi.fn(async () => unauthenticated());
    vi.stubGlobal("fetch", fetchMock);
    const reload = vi.fn();
    vi.stubGlobal("location", { reload, assign: vi.fn(), pathname: "/", search: "" });
    loadUser.mockResolvedValue({ id: "boris", roles: [] });
    const { api, rememberSessionUser } = await import("@/lib/api");
    rememberSessionUser("anna");
    void api("/api/generations", { method: "POST" });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("срок запроса и восстановление входа", () => {
  const signalled = (_url: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      if (!init?.signal?.aborted) resolve(unauthenticated());
      else reject(new DOMException("The operation was aborted.", "AbortError"));
    });

  it("проверка входа после 401 зависла — запрос всё равно кончается по своему сроку", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => unauthenticated()));
    loadUser.mockReturnValue(new Promise(() => {}));
    const { api } = await import("@/lib/api");
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 20);
    const outcome = await Promise.race([
      api("/api/image-edits", { method: "POST", signal: deadline.signal }).then(
        () => "ответ",
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve("висит"), 500)),
    ]);
    expect(outcome).toBeInstanceOf(DOMException);
    expect((outcome as DOMException).name).toBe("AbortError");
  });

  it("срок истёк, пока восстанавливался вход — повтор не уходит", async () => {
    vi.resetModules();
    const fetchMock = vi.fn(signalled);
    vi.stubGlobal("fetch", fetchMock);
    const deadline = new AbortController();
    loadUser.mockImplementation(async () => {
      deadline.abort();
      return { id: "anna", roles: [] };
    });
    const { api } = await import("@/lib/api");
    await expect(api("/api/image-edits", { method: "POST", signal: deadline.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /** Проверка входа отвечает только после срока запроса: редактор уже показал ошибку и снова принимает правки. */
  async function lateAnswer(user: { id: string; roles: string[] } | null) {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => unauthenticated()));
    const assign = vi.fn();
    const reload = vi.fn();
    vi.stubGlobal("location", { assign, reload, pathname: "/", search: "" });
    let answer: (value: typeof user) => void = () => {};
    loadUser.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { api, rememberSessionUser } = await import("@/lib/api");
    rememberSessionUser("anna");
    const deadline = new AbortController();
    const failed = api("/api/image-edits", { method: "POST", signal: deadline.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(loadUser).toHaveBeenCalled());
    deadline.abort();
    expect(await failed).toMatchObject({ name: "AbortError" });
    answer(user);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { assign, reload };
  }

  it("срок истёк, потом проверка сказала «не вошёл» — страница не уходит на вход посреди правки", async () => {
    const { assign } = await lateAnswer(null);
    expect(assign).not.toHaveBeenCalled();
  });

  it("срок истёк, потом вернулся другой аккаунт — страница не перезагружается посреди правки", async () => {
    const { reload } = await lateAnswer({ id: "boris", roles: [] });
    expect(reload).not.toHaveBeenCalled();
  });

  it("настоящая проверка входа: 401 — null без ухода со страницы, конец доступа — событие для студии", async () => {
    vi.resetModules();
    const { loadUser: realLoadUser } = await vi.importActual<typeof import("@/lib/auth-client")>("@/lib/auth-client");
    const assign = vi.fn();
    vi.stubGlobal("location", { assign, pathname: "/", search: "" });
    vi.stubGlobal("fetch", vi.fn(async () => unauthenticated()));
    await expect(realLoadUser()).resolves.toBeNull();
    expect(assign).not.toHaveBeenCalled();

    const ended = vi.fn();
    vi.stubGlobal("dispatchEvent", (event: CustomEvent) => ended(event.type, event.detail));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "access_expired", message: "Доступ закончился" }), { status: 403 })));
    await expect(realLoadUser()).resolves.toBeNull();
    expect(ended).toHaveBeenCalledWith("inko:access-ended", "access_expired");
  });
});

describe("обрыв на чтении ответа", () => {
  const cutBody = (error: Error) =>
    ({ ok: true, status: 200, json: () => Promise.reject(error) }) as unknown as Response;

  it("связь оборвалась посреди тела — по-русски, как обрыв запроса", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => cutBody(new TypeError("network error"))));
    const { api } = await import("@/lib/api");
    await expect(api("/api/feed")).rejects.toThrow("Нет связи. Проверьте интернет и попробуйте ещё раз");
  });

  it("тело обрезано или не JSON — по-русски, без английского текста браузера", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => cutBody(new SyntaxError("Unexpected end of JSON input"))));
    const { api } = await import("@/lib/api");
    await expect(api("/api/feed")).rejects.toThrow("Ответ пришёл не целиком. Попробуйте ещё раз");
  });

  it("штатная отмена остаётся отменой", async () => {
    vi.resetModules();
    const aborted = new DOMException("The operation was aborted.", "AbortError");
    vi.stubGlobal("fetch", vi.fn(async () => cutBody(aborted)));
    const { api } = await import("@/lib/api");
    await expect(api("/api/feed")).rejects.toBe(aborted);
  });
});
