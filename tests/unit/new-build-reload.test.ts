import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Переход на новую версию после выкладки (src/lib/staleBuildReload.ts). Сервер называет свою сборку в потоке событий;
// вкладка со старым кодом обновляется сама, но только в удобный момент: вкладка скрыта или человек ничего не делает,
// нет запуска, загрузки и открытой правки. Перед обновлением — одна проверка, что страница отдаёт ту самую новую сборку:
// пока при переключении отвечают обе копии, вкладка не скачет туда-обратно. Опросов сервера нет.

const OLD = "/assets/main-old.js";
const NEW = "/assets/main-new.js";
const page = (src: string) => `<!doctype html><html><head><script type="module" crossorigin src="${src}"></script></head></html>`;

type Env = { visibilityState: "visible" | "hidden"; activeElement: unknown; media: { paused: boolean; ended: boolean }[] };

/** Поле ввода на странице: значение, место в разметке (внутри чего оно), на странице ли ещё. */
type Field = {
  tagName: string;
  type?: string;
  value: string;
  isContentEditable: boolean;
  isConnected: boolean;
  shown: boolean;
  inside: string[];
  closest: (selector: string) => unknown;
  checkVisibility: () => boolean;
};
function field(options: { tagName?: string; value?: string; inside?: string[] } = {}): Field {
  const self: Field = {
    tagName: options.tagName ?? "TEXTAREA",
    value: options.value ?? "",
    isContentEditable: false,
    isConnected: true,
    shown: true,
    inside: options.inside ?? [],
    closest: (selector: string) => (selector.split(",").some((part) => self.inside.includes(part.trim())) ? {} : null),
    checkVisibility: () => self.shown,
  };
  return self;
}

async function setup(options: { memory?: Map<string, string>; pages?: string[] } = {}) {
  vi.resetModules();
  const reload = vi.fn();
  const win = Object.assign(new EventTarget(), { location: { reload } });
  const env: Env = { visibilityState: "visible", activeElement: null, media: [] };
  const doc = Object.defineProperties(
    Object.assign(new EventTarget(), { querySelector: () => ({ getAttribute: () => OLD }), querySelectorAll: () => env.media }),
    {
      visibilityState: { get: () => env.visibilityState },
      hidden: { get: () => env.visibilityState === "hidden" },
      activeElement: { get: () => env.activeElement },
    },
  );
  const memory = options.memory ?? new Map<string, string>();
  const pages = [...(options.pages ?? [])];
  let lastPage = page(NEW);
  const fetchPage = vi.fn(async () => {
    lastPage = pages.shift() ?? lastPage;
    return new Response(lastPage, { status: 200 });
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("fetch", fetchPage);
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => memory.set(key, value) });
  const module = await import("@/lib/staleBuildReload");
  module.reloadOnStaleBuild();
  const type = () => win.dispatchEvent(new Event("keydown"));
  const hide = () => {
    env.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    env.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  /** Событие со страницы: цель — элемент, слушатели — на окне. */
  const fire = (type: string, target: unknown) => {
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: target });
    win.dispatchEvent(event);
  };
  /** Человек встал в поле и напечатал. */
  const edit = (input: Field, text: string) => {
    env.activeElement = input;
    fire("focusin", input);
    input.value = text;
    fire("input", input);
  };
  /** Текст попал в поле без фокуса заранее (автофокус, фокус из кода): первое событие — ввод. */
  const typeInto = (input: Field, text: string) => {
    env.activeElement = input;
    input.value = text;
    fire("input", input);
  };
  /** Ушёл из поля в другое место страницы. */
  const leave = () => {
    env.activeElement = null;
  };
  return { module, reload, fetchPage, type, hide, show, edit, typeInto, leave, env, fire, memory };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("сервер назвал новую сборку", () => {
  it("человек ничего не делает — обновление после паузы, одна проверка страницы", async () => {
    const { module, reload, fetchPage } = await setup();
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("сборка та же, что открыта, — ничего не происходит", async () => {
    const { module, reload, fetchPage } = await setup();
    module.noticeServerBuild(OLD);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("человек печатает — обновление ждёт тишины после последней клавиши", async () => {
    const { module, reload, type } = await setup();
    module.noticeServerBuild(NEW);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      type();
    }
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("вкладку скрыли — обновление, не дожидаясь паузы, но не в первые секунды после выкладки", async () => {
    const { module, reload, type, hide } = await setup();
    type();
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_SETTLE_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("идёт запуск или загрузка — обновление ждёт их конца", async () => {
    const { module, reload } = await setup();
    const launch = module.holdStaleReload();
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    launch();
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS + 1_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("при переключении страницу отдала старая копия — не обновляется, проверяет снова через минуту", async () => {
    const { module, reload, fetchPage } = await setup({ pages: [page(OLD), page(NEW)] });
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS + 1_000);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(module.CONFIRM_RETRY_MS);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("страница отдаёт не ту сборку, что назвал сервер, — не обновляется; проверки кончаются", async () => {
    const { module, reload, fetchPage } = await setup({ pages: [] });
    fetchPage.mockImplementation(async () => new Response(page("/assets/main-other.js")));
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    expect(fetchPage).toHaveBeenCalledTimes(module.CONFIRM_ATTEMPTS);
  });

  it("обновились, а открылась прежняя сборка — повтор через короткую паузу, затем паузы длиннее: без круга", async () => {
    const memory = new Map<string, string>();
    const first = await setup({ memory });
    first.module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(first.module.NEW_BUILD_QUIET_MS + 1_000);
    expect(first.reload).toHaveBeenCalledTimes(1);

    // Страница после обновления — снова старый код (тот же sessionStorage вкладки): попала на старую копию.
    const [short, longer] = first.module.SAME_BUILD_PAUSES_MS;
    const second = await setup({ memory });
    second.module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(short! - 2_000);
    expect(second.reload).not.toHaveBeenCalled();
    // Новой вести ждать не нужно: после паузы вкладка сама пробует снова.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(second.reload).toHaveBeenCalledTimes(1);

    // И снова старая копия — следующая пауза длиннее.
    const third = await setup({ memory });
    third.module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(short! + 1_000);
    expect(third.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(longer! - short!);
    expect(third.reload).toHaveBeenCalledTimes(1);
  });

  it("старая копия застряла ненадолго — вкладка не остаётся на старой версии дольше пары минут", async () => {
    const memory = new Map<string, string>();
    const first = await setup({ memory });
    first.module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(first.module.NEW_BUILD_QUIET_MS + 1_000);
    const second = await setup({ memory });
    second.module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(second.reload).toHaveBeenCalledTimes(1);
  });

  it("без вестей от сервера страницу никто не опрашивает", async () => {
    const { fetchPage } = await setup();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

describe("человек занят, хоть и ничего не трогает", () => {
  it("смотрит урок во встроенном плеере (фокус в рамке плеера) — не обновляется, пока не выйдет из плеера", async () => {
    const { module, reload, env } = await setup();
    env.activeElement = { tagName: "IFRAME" };
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    env.activeElement = null;
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS + 1_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("играет звук — не обновляется, даже на скрытой вкладке", async () => {
    const { module, reload, env, hide } = await setup();
    env.media = [{ paused: false, ended: false }];
    hide();
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    env.media[0]!.paused = true;
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("набранный и не сохранённый текст", () => {
  it("в поле формы набран текст — не обновляется ни после паузы, ни на скрытой вкладке", async () => {
    const { module, reload, edit, hide } = await setup();
    edit(field({ value: "" }), "Описание навыка");
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    hide();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("текст стёрли до прежнего — снова можно обновиться", async () => {
    const { module, reload, edit, hide } = await setup();
    const name = field({ tagName: "INPUT", value: "Анна" });
    edit(name, "Анна К");
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    edit(name, "Анна");
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("набрал без фокуса заранее (автофокус) — текст всё равно держит", async () => {
    const { module, reload, typeInto, hide } = await setup();
    typeInto(field({ value: "" }), "Описание навыка");
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(10 * module.NEW_BUILD_QUIET_MS);
    expect(reload).not.toHaveBeenCalled();
  });

  it("поле заполнил сервер, а человек ничего не набирал — не держит", async () => {
    const { module, reload, env, fire, hide } = await setup();
    const name = field({ value: "" });
    env.activeElement = name;
    fire("focusin", name);
    name.value = "Анна из профиля";
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("набранное в поле, которого не видно и где нет фокуса (свёрнутый блок), не держит вечно", async () => {
    const { module, reload, edit, leave, hide } = await setup();
    const filter = field();
    edit(filter, "kling");
    leave();
    filter.shown = false;
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("набранное поле на виду держит, даже когда фокус ушёл и вкладка скрыта", async () => {
    const { module, reload, edit, leave, hide } = await setup();
    edit(field(), "Описание");
    leave();
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(10 * module.NEW_BUILD_QUIET_MS);
    expect(reload).not.toHaveBeenCalled();
  });

  it("окно с набранным текстом закрыли — текста больше нет, держать нечего", async () => {
    const { module, reload, edit, hide } = await setup();
    const input = field();
    edit(input, "передумал");
    input.isConnected = false;
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("поле, которое само переживает обновление (промпт, чат агента, поиск), не держит", async () => {
    const { module, reload, edit, hide } = await setup();
    edit(field({ inside: ["[data-reload-safe]"] }), "Кот на подоконнике");
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("тишина отсчитывается заново", () => {
  it("агент отвечал пять минут, человек читал — после ответа ждём паузу, а не обновляемся сразу", async () => {
    const { module, reload } = await setup();
    const answer = module.holdStaleReload();
    module.noticeServerBuild(NEW);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    answer();
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS - 1_000);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("очередь файлов: между файлами загрузка отпускает на миг — страница не обновляется посреди очереди", async () => {
    const { module, reload } = await setup();
    module.noticeServerBuild(NEW);
    for (let i = 0; i < 5; i++) {
      const upload = module.holdStaleReload();
      await vi.advanceTimersByTimeAsync(2 * module.NEW_BUILD_QUIET_MS);
      upload();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reload).not.toHaveBeenCalled();
  });

  it("человек вернулся на вкладку — не обновляется в первую же секунду", async () => {
    const { module, reload, hide, show, env } = await setup();
    // Вкладка скрыта, играет музыка — обновиться нельзя; выключил звук и вернулся на вкладку.
    env.media = [{ paused: false, ended: false }];
    module.noticeServerBuild(NEW);
    hide();
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 7_000);
    env.media[0]!.paused = true;
    show();
    await vi.advanceTimersByTimeAsync(module.NEW_BUILD_QUIET_MS - 1_000);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("сбой куска кода после выкладки", () => {
  it("кусок не грузится, а сборка на сервере та же (блокировщик, прокси, офлайн) — страница не перезагружается по кругу", async () => {
    const { module, reload, fetchPage } = await setup({ pages: [] });
    fetchPage.mockImplementation(async () => new Response(page(OLD)));
    for (let i = 0; i < 5; i++) {
      module.noticeChunkFailure(new Error("Failed to fetch dynamically imported module"));
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    }
    fetchPage.mockImplementation(async () => Promise.reject(new TypeError("Failed to fetch")));
    module.noticeChunkFailure(new Error("Failed to fetch dynamically imported module"));
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("человек только что печатал — обновление через пару секунд тишины, а не посреди слова", async () => {
    const { module, reload, type } = await setup();
    type();
    const failure = new Error("Failed to fetch dynamically imported module");
    window.dispatchEvent(Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: failure }));
    await vi.advanceTimersByTimeAsync(module.CHUNK_QUIET_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("сбой отрисовки (src/app/RenderGuard.tsx)", () => {
  it("на сервере уже новая версия — страница сама перезагружается на неё", async () => {
    const { module, reload } = await setup();
    expect(await module.reloadAfterRenderCrash()).toBe(true);
    await vi.advanceTimersByTimeAsync(module.CHUNK_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("версия та же — не перезагружается: показать сообщение с «Обновить»", async () => {
    const { module, reload, fetchPage } = await setup();
    fetchPage.mockImplementation(async () => new Response(page(OLD)));
    expect(await module.reloadAfterRenderCrash()).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("сервер не отвечает — не перезагружается", async () => {
    const { module, reload, fetchPage } = await setup();
    fetchPage.mockImplementation(async () => Promise.reject(new TypeError("Failed to fetch")));
    expect(await module.reloadAfterRenderCrash()).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("перезагрузились, а сбой снова и сервер снова зовёт «новую» версию (две копии) — не по кругу", async () => {
    const memory = new Map<string, string>();
    const first = await setup({ memory });
    expect(await first.module.reloadAfterRenderCrash()).toBe(true);
    await vi.advanceTimersByTimeAsync(first.module.CHUNK_QUIET_MS);
    expect(first.reload).toHaveBeenCalledTimes(1);
    // Та же вкладка после перезагрузки: память вкладки сохранилась, код (по ошибке копий) — прежний.
    const second = await setup({ memory });
    expect(await second.module.reloadAfterRenderCrash()).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.reload).not.toHaveBeenCalled();
  });

  it("открыт редактор — перезагрузка ждёт, пока его закроют", async () => {
    const { module, reload } = await setup();
    const release = module.holdStaleReload();
    expect(await module.reloadAfterRenderCrash()).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reload).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(module.CHUNK_QUIET_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
