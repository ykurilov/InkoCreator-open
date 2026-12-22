import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Перезагрузка после выкладки (src/lib/staleBuildReload.ts): сбой своего куска с повторами (шрифт подписей) страницу
// не перезагружает, а сбой другого куска в то же время — перезагружает, как всегда. Пока открыта несохранённая правка,
// перезагрузка ждёт, когда её закроют.

type Window = EventTarget & { location: { reload: () => void } };

async function setup() {
  vi.resetModules();
  const reload = vi.fn();
  const target = Object.assign(new EventTarget(), { location: { reload } }) as Window;
  const memory = new Map<string, string>();
  vi.stubGlobal("window", target);
  // На сервере уже новая сборка: сбой куска — из-за выкладки.
  vi.stubGlobal("document", Object.assign(new EventTarget(), { querySelector: () => ({ getAttribute: () => "/assets/main-old.js" }) }));
  vi.stubGlobal("fetch", async () => new Response('<script type="module" crossorigin src="/assets/main-new.js"></script>'));
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) });
  const module = await import("@/lib/staleBuildReload");
  module.reloadOnStaleBuild();
  /** Сбой куска так, как его сообщает Vite: событие с ошибкой, затем та же ошибка у того, кто грузил. */
  const fail = (error: Error) => {
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: error });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) throw error;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  return { module, reload, fail, settle };
}

beforeEach(() => vi.useRealTimers());
afterEach(() => vi.unstubAllGlobals());

describe("перезагрузка при устаревшей сборке", () => {
  it("сбой чужого куска — перезагрузка", async () => {
    const { reload, fail, settle } = await setup();
    await Promise.resolve()
      .then(() => fail(new Error("Failed to fetch dynamically imported module")))
      .catch(() => undefined);
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("сбой своего куска (withoutStaleReload) — без перезагрузки, ошибку получает вызывающий", async () => {
    const { module, reload, fail, settle } = await setup();
    const own = new Error("Importing a module script failed.");
    await expect(module.withoutStaleReload(async () => fail(own))).rejects.toBe(own);
    await settle();
    expect(reload).not.toHaveBeenCalled();
  });

  it("свой кусок ещё грузится, а упал чужой — перезагрузка не гаснет", async () => {
    const { module, reload, fail, settle } = await setup();
    let release!: () => void;
    const pending = module.withoutStaleReload(() => new Promise<void>((resolve) => (release = resolve)));
    await Promise.resolve()
      .then(() => fail(new Error("Failed to fetch dynamically imported module")))
      .catch(() => undefined);
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    release();
    await pending;
  });
});

describe("открыта несохранённая правка", () => {
  it("сбой куска не перезагружает страницу, пока правка открыта; закрыли — перезагрузка один раз", async () => {
    const { module, reload, fail, settle } = await setup();
    const release = module.holdStaleReload();
    await Promise.resolve()
      .then(() => fail(new Error("Failed to fetch dynamically imported module")))
      .catch(() => undefined);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    vi.useFakeTimers();
    release();
    release();
    // Правку закрыли — пара секунд тишины, а не обновление в тот же миг.
    vi.advanceTimersByTime(module.CHUNK_QUIET_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("закрыли правку без сбоя — без перезагрузки; две открытые — ждём обе", async () => {
    const { module, reload, fail, settle } = await setup();
    module.holdStaleReload()();
    expect(reload).not.toHaveBeenCalled();
    const first = module.holdStaleReload();
    const second = module.holdStaleReload();
    await Promise.resolve()
      .then(() => fail(new Error("Failed to fetch dynamically imported module")))
      .catch(() => undefined);
    await settle();
    vi.useFakeTimers();
    first();
    vi.advanceTimersByTime(module.CHUNK_QUIET_MS);
    expect(reload).not.toHaveBeenCalled();
    second();
    vi.advanceTimersByTime(module.CHUNK_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("правка только что сохранена", () => {
  it("редактор закрылся после «Сохранить» — перезагрузка ждёт, пока видно «Сохранено»", async () => {
    const { module, reload, fail, settle } = await setup();
    const editor = module.holdStaleReload();
    await Promise.resolve()
      .then(() => fail(new Error("Failed to fetch dynamically imported module")))
      .catch(() => undefined);
    await settle();
    vi.useFakeTimers();
    module.holdStaleReloadFor(5_000);
    editor();
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000 + module.CHUNK_QUIET_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("ошибка куска, за которой следует перезагрузка", () => {
  it("в журнал не идёт: страница сейчас перезагрузится", async () => {
    const { module, fail, settle } = await setup();
    const stale = new Error("Failed to fetch dynamically imported module");
    await Promise.resolve()
      .then(() => fail(stale))
      .catch(() => undefined);
    // Ошибка доходит до отчёта раньше, чем назначенная перезагрузка.
    expect(module.awaitsStaleReload(stale)).toBe(true);
    await settle();
    expect(module.awaitsStaleReload(new Error("другая"))).toBe(false);
  });

  it("свой кусок с повторами и сбой, за которым перезагрузки не будет (уже была минуту назад), — идут в журнал", async () => {
    const { module, reload, fail, settle } = await setup();
    const own = new Error("Importing a module script failed.");
    await expect(module.withoutStaleReload(async () => fail(own))).rejects.toBe(own);
    expect(module.awaitsStaleReload(own)).toBe(false);
    const first = new Error("Failed to fetch dynamically imported module");
    await Promise.resolve().then(() => fail(first)).catch(() => undefined);
    await settle();
    const again = new Error("Failed to fetch dynamically imported module");
    await Promise.resolve().then(() => fail(again)).catch(() => undefined);
    expect(module.awaitsStaleReload(again)).toBe(false);
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("вышла ли новая сборка", () => {
  const page = (src: string) => `<!doctype html><html><head><script type="module" crossorigin src="${src}"></script></head></html>`;

  it("главный скрипт свежей страницы другой — новая; тот же или страница не пришла — нет", async () => {
    const { module } = await setup();
    const fetchPage = (html: string | null) => async () => (html === null ? null : html);
    expect(await module.buildReplaced("/assets/index-old.js", fetchPage(page("/assets/index-new.js")))).toBe(true);
    expect(await module.buildReplaced("/assets/index-old.js", fetchPage(page("/assets/index-old.js")))).toBe(false);
    expect(await module.buildReplaced("/assets/index-old.js", fetchPage(null))).toBe(false);
    expect(await module.buildReplaced(null, fetchPage(page("/assets/index-new.js")))).toBe(false);
  });
});
