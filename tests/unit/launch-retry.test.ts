import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicCatalog } from "@shared/catalog";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";

// Во время выкладки сервер на секунду-другую недоступен: запуск не теряется, браузер повторяет тот же запрос
// с тем же clientId, и сервер второй раз не списывает.

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));
vi.mock("@/features/feed/cache", () => ({ prependPending: vi.fn() }));

const catalog = publicCatalog(1);
const studio = { ...catalog, video: { priceVersion: videoPriceVersion(catalog.markup, videoCatalog), models: videoCatalog } };
const accepted = () => new Response(JSON.stringify({ generation: { id: "g" }, results: [], balance: 777 }), { status: 201 });
const gateway = (status: number) => new Response("<html>Bad Gateway</html>", { status, headers: { "content-type": "text/html" } });
const apiError = (status: number, error: string) =>
  new Response(JSON.stringify({ error, message: "Не хватает кредитов" }), { status, headers: { "content-type": "application/json" } });
const offline = () => new TypeError("Failed to fetch");

let bodies: string[];

async function setup(answers: Array<() => Response | Error>) {
  vi.resetModules();
  bodies = [];
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
    bodies.push(String(init.body));
    const answer = (answers.shift() ?? accepted)();
    if (answer instanceof Error) throw answer;
    return answer;
  });
  vi.stubGlobal("fetch", fetchMock);
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  const { promptBar } = await import("@/features/prompt-bar/store");
  const { launchGeneration } = await import("@/features/prompt-bar/launch");
  promptBar.setUser("anna");
  promptBar.setCatalog(studio);
  promptBar.setPrompt("кот на подоконнике");
  const client = new QueryClient();
  return { fetchMock, client, promptBar, launch: () => launchGeneration(client, promptBar.get(), studio) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("повтор запуска при сбое связи", () => {
  it.each([
    ["нет связи", offline],
    ["502", () => gateway(502)],
    ["503", () => gateway(503)],
    ["504", () => gateway(504)],
    ["ответ пришёл не целиком", () => new Response('{"generation":', { status: 201, headers: { "content-type": "application/json" } })],
  ])("%s — повторяет тот же запрос с тем же clientId и запускает", async (_name, failure) => {
    const { fetchMock, launch } = await setup([failure, failure]);
    const result = launch();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!).clientId).toEqual(expect.any(String));
  });

  it("ответ сервера с ошибкой (402) не повторяет", async () => {
    const { fetchMock, launch } = await setup([() => apiError(402, "insufficient_credits")]);
    const result = launch();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toMatchObject({ ok: false, message: "Не хватает кредитов на эту генерацию" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("503 с кодом unavailable (вход не работает) — ответ, а не сбой связи: не повторяет и показывает его текст", async () => {
    const loginDown = () =>
      new Response(JSON.stringify({ error: "unavailable", message: "Вход сейчас не работает. Попробуйте через минуту" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    const { fetchMock, launch } = await setup([loginDown]);
    const result = launch();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual({ ok: false, message: "Вход сейчас не работает. Попробуйте через минуту" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("сервер так и не ответил за минуту — сообщает «нет связи», и каждый повтор был тем же запросом", async () => {
    const { fetchMock, launch } = await setup(Array.from({ length: 100 }, () => offline));
    const result = launch();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await result).toEqual({ ok: false, message: "Нет связи. Проверьте интернет и попробуйте ещё раз" });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
    expect(fetchMock.mock.calls.length).toBeLessThan(40);
    expect(new Set(bodies).size).toBe(1);
  });

  it("сервер принял запрос и молчит — запуск кончается сроком, а не ждёт вечно; повтор идёт с тем же clientId", async () => {
    const { launch } = await setup([]);
    const silent = vi.fn((_path: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
    });
    vi.stubGlobal("fetch", silent);
    const result = launch();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await Promise.race([result, Promise.resolve("ещё ждёт")])).toEqual({
      ok: false,
      message: "Сервер долго не отвечает. Повторите сейчас с теми же настройками — если запуск уже дошёл, второй раз не спишем",
    });
    expect(silent).toHaveBeenCalledTimes(1);
    const lostClientId = JSON.parse(bodies[0]!).clientId;
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), accepted())));
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[1]!).clientId).toBe(lostClientId);
  });

  it("после «нет связи» повтор с теми же параметрами идёт с тем же clientId, с новыми — с новым", async () => {
    const { promptBar, launch } = await setup(Array.from({ length: 100 }, () => offline));
    const lost = launch();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await lost).toMatchObject({ ok: false });
    const lostClientId = JSON.parse(bodies[0]!).clientId;

    bodies = [];
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), accepted())));
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[0]!).clientId).toBe(lostClientId);

    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[1]!).clientId).not.toBe(lostClientId);
    promptBar.setPrompt("кот на крыше");
    expect(await launch()).toEqual({ ok: true });
    expect(new Set(bodies.map((body) => JSON.parse(body).clientId)).size).toBe(3);
  });

  it("неясный запуск забывается через несколько минут: те же параметры через час — новая работа, а не старая", async () => {
    const { launch } = await setup(Array.from({ length: 100 }, () => offline));
    const lost = launch();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await lost).toMatchObject({ ok: false });
    const lostClientId = JSON.parse(bodies[0]!).clientId;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    bodies = [];
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), accepted())));
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[0]!).clientId).not.toBe(lostClientId);
  });

  it("после «нет связи» новые параметры — новый clientId", async () => {
    const { promptBar, launch } = await setup(Array.from({ length: 100 }, () => offline));
    const lost = launch();
    await vi.advanceTimersByTimeAsync(120_000);
    await lost;
    const lostClientId = JSON.parse(bodies[0]!).clientId;
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), accepted())));
    promptBar.setPrompt("кот на крыше");
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies.at(-1)!).clientId).not.toBe(lostClientId);
  });

  it("запуск A потерялся, B прошёл — повтор A всё равно идёт с clientId A", async () => {
    const { promptBar, launch } = await setup(Array.from({ length: 100 }, () => offline));
    const lost = launch();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await lost).toMatchObject({ ok: false });
    const lostClientId = JSON.parse(bodies.at(-1)!).clientId;
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), accepted())));

    promptBar.setPrompt("кот на крыше");
    expect(await launch()).toEqual({ ok: true });
    promptBar.setPrompt("кот на подоконнике");
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies.at(-1)!).clientId).toBe(lostClientId);
  });

  it("после ответа 500 повтор с теми же параметрами идёт с тем же clientId: первый запуск мог успеть списать", async () => {
    const { fetchMock, launch } = await setup([() => apiError(500, "internal")]);
    expect(await launch()).toMatchObject({ ok: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[1]!).clientId).toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("отказ 422 — причины сервера из issues, а не общее «Проверьте параметры»", async () => {
    const invalid = () =>
      new Response(
        JSON.stringify({ error: "invalid", message: "Проверьте параметры", issues: [{ path: "prompt", message: "Нет референса @Image_3." }, { path: "count", message: "Не больше 4 вариантов." }] }),
        { status: 422, headers: { "content-type": "application/json" } },
      );
    const { launch } = await setup([invalid]);
    expect(await launch()).toEqual({ ok: false, message: "Нет референса @Image_3. Не больше 4 вариантов." });
  });

  it("«Цена изменилась», а свежий каталог не приходит — запуск всё равно кончается сроком, окно не заперто", async () => {
    const { launch } = await setup([]);
    const fetchMock = vi.fn((path: string, init: RequestInit) => {
      if (path === "/api/generations") return Promise.resolve(apiError(409, "price_changed"));
      // Каталог повис: отвечает только обрывом.
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError"))));
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = launch();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await Promise.race([result, Promise.resolve("ещё ждёт")])).toEqual({ ok: false, message: "Цена изменилась. Проверьте и запустите ещё раз" });
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/api/generations", "/api/bootstrap"]);
  });

  it("тот же запуск, пока первый в пути (окно закрыли и запустили снова), — одна работа: второй ждёт ответа первого", async () => {
    const { launch } = await setup([]);
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn((_path: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Promise<Response>((resolve) => (answer = resolve));
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = launch();
    const second = launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(accepted());
    expect(await first).toEqual({ ok: true });
    // Сообщение о запуске — одно: о нём уже сказал первый.
    expect(await second).toEqual({ ok: true, joined: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Первый кончился — те же параметры снова уже новая работа.
    void launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(bodies[1]!).clientId).not.toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("тот же запуск по новой цене, пока в пути запуск по старой, — уходит сам, а не получает отказ старого", async () => {
    await setup([]);
    const { submitLaunch } = await import("@/features/prompt-bar/launch");
    const answers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((path: string, init: RequestInit) => {
      if (path === "/api/bootstrap") return Promise.resolve(new Response(JSON.stringify({ catalog: studio }), { status: 200 }));
      bodies.push(String(init.body));
      return new Promise<Response>((resolve) => answers.push(resolve));
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient();
    const old = submitLaunch(client, "/api/upscales", { expectedPrice: 10 }, "Не хватает кредитов");
    const fresh = submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies.map((body) => JSON.parse(body).expectedPrice)).toEqual([10, 12]);
    answers[0]!(apiError(409, "price_changed"));
    answers[1]!(accepted());
    expect(await old).toMatchObject({ ok: false });
    expect(await fresh).toEqual({ ok: true });
  });

  it("тот же запуск по новой цене, пока первый в пути, — с clientId первого: дошёл первый — сервер узнает повтор и второй раз не спишет", async () => {
    await setup([]);
    const { submitLaunch } = await import("@/features/prompt-bar/launch");
    const answers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn((_path: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Promise<Response>((resolve) => answers.push(resolve));
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient();
    const old = submitLaunch(client, "/api/upscales", { expectedPrice: 10 }, "Не хватает кредитов");
    const fresh = submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    const [oldBody, freshBody] = bodies.map((body) => JSON.parse(body));
    expect(freshBody.expectedPrice).toBe(12);
    expect(freshBody.clientId).toBe(oldBody.clientId);
    answers[0]!(accepted());
    answers[1]!(new Response(JSON.stringify({ generation: { id: "g" }, results: [], balance: 777 }), { status: 200 }));
    expect(await old).toEqual({ ok: true });
    // Сервер узнал повтор: работа та же, о ней уже сказал первый — второго «Увеличиваем» нет.
    expect(await fresh).toEqual({ ok: true, joined: true });
    // Оба кончились — те же параметры снова уже новая работа.
    void submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(bodies[2]!).clientId).not.toBe(oldBody.clientId);
  });

  it("первый запуск по старой цене кончился «нет связи», пока в пути запуск по новой, — повтор всё равно с тем же clientId", async () => {
    await setup([]);
    const { submitLaunch } = await import("@/features/prompt-bar/launch");
    const answers: Array<(response: Response | Error) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Promise<Response>((resolve, reject) => answers.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer))));
      }),
    );
    const client = new QueryClient();
    const old = submitLaunch(client, "/api/upscales", { expectedPrice: 10 }, "Не хватает кредитов");
    const fresh = submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    answers[0]!(apiError(500, "internal"));
    answers[1]!(apiError(500, "internal"));
    expect(await old).toMatchObject({ ok: false });
    expect(await fresh).toMatchObject({ ok: false });
    void submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(bodies.map((body) => JSON.parse(body).clientId)).size).toBe(1);
  });

  it("первый по старой цене оборвался, а второй по новой с тем же clientId прошёл — следующий запуск уже новая работа", async () => {
    await setup([]);
    const { submitLaunch } = await import("@/features/prompt-bar/launch");
    const answers: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Promise<Response>((resolve) => answers.push(resolve));
      }),
    );
    const client = new QueryClient();
    const old = submitLaunch(client, "/api/upscales", { expectedPrice: 10 }, "Не хватает кредитов");
    const fresh = submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    answers[0]!(apiError(500, "internal"));
    expect(await old).toMatchObject({ ok: false });
    answers[1]!(accepted());
    expect(await fresh).toEqual({ ok: true });
    void submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(bodies[2]!).clientId).not.toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("второй по новой цене прошёл, а первый по старой с тем же clientId оборвался позже — следующий запуск уже новая работа (аудит 49, L1)", async () => {
    await setup([]);
    const { submitLaunch } = await import("@/features/prompt-bar/launch");
    const answers: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return new Promise<Response>((resolve) => answers.push(resolve));
      }),
    );
    const client = new QueryClient();
    const old = submitLaunch(client, "/api/upscales", { expectedPrice: 10 }, "Не хватает кредитов");
    const fresh = submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    answers[1]!(accepted());
    expect(await fresh).toEqual({ ok: true });
    answers[0]!(apiError(500, "internal"));
    expect(await old).toMatchObject({ ok: false });
    void submitLaunch(client, "/api/upscales", { expectedPrice: 12 }, "Не хватает кредитов");
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(bodies[2]!).clientId).not.toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("после сбоя повтор тех же параметров узнан сервером как прежний запуск (200) — человеку сказано, что новой работы нет; следующий запуск — новая работа (аудит 49, L1)", async () => {
    const repeated = () => new Response(JSON.stringify({ generation: { id: "g" }, results: [], balance: 777 }), { status: 200 });
    const { launch } = await setup([() => apiError(500, "internal"), repeated]);
    expect(await launch()).toMatchObject({ ok: false });
    const second = await launch();
    expect(JSON.parse(bodies[1]!).clientId).toBe(JSON.parse(bodies[0]!).clientId);
    expect(second).toMatchObject({ ok: true, notice: expect.stringMatching(/уже/) });
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[2]!).clientId).not.toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("повторный запуск (200), который уже упал — честное уведомление о возврате кредитов, а при частичном падении — про возврат за невышедшие", async () => {
    const { LAUNCH_REPEATED_NOTICE, repeatedLaunchNotice } = await import("@/features/prompt-bar/launch");

    expect(repeatedLaunchNotice([])).toBe(LAUNCH_REPEATED_NOTICE);
    expect(repeatedLaunchNotice([{ status: "pending" }, { status: "ready" }])).toBe(LAUNCH_REPEATED_NOTICE);

    const allFailed = repeatedLaunchNotice([{ status: "failed" }, { status: "failed" }]);
    expect(allFailed).toMatch(/ошибк/i);
    expect(allFailed).toMatch(/кредиты вернулись/i);
    expect(allFailed).not.toMatch(/кредиты списаны/i);

    const partialFailed = repeatedLaunchNotice([{ status: "ready" }, { status: "failed" }]);
    expect(partialFailed).toMatch(/кредиты списаны один раз/i);
    expect(partialFailed).toMatch(/вернулись/i);

    const failedRepeated = () =>
      new Response(JSON.stringify({ generation: { id: "g" }, results: [{ id: "r1", status: "failed" }], balance: 777 }), { status: 200 });
    const { launch: launchFailed } = await setup([() => apiError(500, "internal"), failedRepeated]);
    expect(await launchFailed()).toMatchObject({ ok: false });
    expect(await launchFailed()).toEqual({ ok: true, notice: allFailed });

    const partialRepeated = () =>
      new Response(JSON.stringify({ generation: { id: "g" }, results: [{ id: "r1", status: "ready" }, { id: "r2", status: "failed" }], balance: 777 }), { status: 200 });
    const { launch: launchPartial } = await setup([() => apiError(500, "internal"), partialRepeated]);
    expect(await launchPartial()).toMatchObject({ ok: false });
    expect(await launchPartial()).toEqual({ ok: true, notice: partialFailed });

    const okRepeated = () =>
      new Response(JSON.stringify({ generation: { id: "g" }, results: [{ id: "r1", status: "pending" }], balance: 777 }), { status: 200 });
    const { launch: launchOk } = await setup([() => apiError(500, "internal"), okRepeated]);
    expect(await launchOk()).toMatchObject({ ok: false });
    expect(await launchOk()).toEqual({ ok: true, notice: LAUNCH_REPEATED_NOTICE });
  });

  it("свой же повтор внутри запуска получил 200 — обычный успех без пояснений", async () => {
    const repeated = () => new Response(JSON.stringify({ generation: { id: "g" }, results: [], balance: 777 }), { status: 200 });
    const { launch } = await setup([offline, repeated]);
    const result = launch();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual({ ok: true });
  });

  it("два «Цена изменилась» подряд — одно обновление каталога: поздний ответ не затрёт свежий", async () => {
    const { launch, promptBar } = await setup([]);
    const catalogs: Array<(body: unknown) => void> = [];
    const fetchMock = vi.fn((path: string) => {
      if (path === "/api/generations") return Promise.resolve(apiError(409, "price_changed"));
      return new Promise<Response>((resolve) => catalogs.push((body) => resolve(new Response(JSON.stringify(body), { status: 200 }))));
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = launch();
    promptBar.setPrompt("собака на диване");
    const second = launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/bootstrap")).toHaveLength(1);
    catalogs[0]!({ catalog: studio });
    expect(await first).toMatchObject({ ok: false });
    expect(await second).toMatchObject({ ok: false });
  });

  it("поздний ответ запуска не затирает баланс, пришедший событием", async () => {
    const { client, launch } = await setup([]);
    client.setQueryData(["balance"], 500);
    expect(await launch()).toEqual({ ok: true });
    expect(client.getQueryData(["balance"])).toBe(500);
  });

  it("запоздалый 402 не пишет свой баланс поверх свежего — баланс перечитывается", async () => {
    const poor = () =>
      new Response(JSON.stringify({ error: "insufficient_credits", message: "Не хватает кредитов", balance: 3 }), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    const { client, launch } = await setup([poor]);
    client.setQueryData(["balance"], 500);
    expect(await launch()).toMatchObject({ ok: false, reason: "insufficient_credits" });
    expect(client.getQueryData(["balance"])).toBe(500);
    expect(client.getQueryState(["balance"])?.isInvalidated).toBe(true);
  });

  it("после таймаута и обновления страницы повтор с теми же параметрами переиспользует clientId из sessionStorage и удаляет его после успеха", async () => {
    const tabSaved = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => tabSaved.get(key) ?? null,
      setItem: (key: string, value: string) => void tabSaved.set(key, value),
      removeItem: (key: string) => void tabSaved.delete(key),
    };
    const { client, launch } = await setup([() => apiError(500, "internal")]);
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    client.setQueryData(["user"], { id: "user-anna" });

    expect(await launch()).toMatchObject({ ok: false });
    const lostClientId = JSON.parse(bodies[0]!).clientId;
    expect(tabSaved.size).toBe(1);
    expect([...tabSaved.keys()][0]).toContain("user-anna");

    // Имитация перезагрузки страницы: модули загружены заново, sessionStorage сохранился.
    vi.resetModules();
    const reloadBodies: string[] = [];
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      reloadBodies.push(String(init.body));
      return accepted();
    }));
    const { promptBar: bar2 } = await import("@/features/prompt-bar/store");
    const { launchGeneration: launch2 } = await import("@/features/prompt-bar/launch");
    bar2.setUser("anna");
    bar2.setCatalog(studio);
    bar2.setPrompt("кот на подоконнике");

    // Другой пользователь не получает чужой clientId.
    const otherClient = new QueryClient();
    otherClient.setQueryData(["user"], { id: "user-boris" });
    expect(await launch2(otherClient, bar2.get(), studio)).toEqual({ ok: true });
    expect(JSON.parse(reloadBodies[0]!).clientId).not.toBe(lostClientId);

    // Тот же пользователь после перезагрузки переиспользует clientId, а после успеха запись очищается.
    const sameClient = new QueryClient();
    sameClient.setQueryData(["bootstrap"], { user: { id: "user-anna" } });
    expect(await launch2(sameClient, bar2.get(), studio)).toEqual({ ok: true });
    expect(JSON.parse(reloadBodies[1]!).clientId).toBe(lostClientId);
    expect(tabSaved.get([...tabSaved.keys()][0] ?? "")).toBeUndefined();

    // Следующий запуск уже с новым clientId.
    expect(await launch2(sameClient, bar2.get(), studio)).toEqual({ ok: true });
    expect(JSON.parse(reloadBodies[2]!).clientId).not.toBe(lostClientId);
  });

  it("не падает, если sessionStorage недоступен (приватный режим), и всё равно сохраняет clientId в памяти", async () => {
    const { launch } = await setup([() => apiError(500, "internal"), accepted]);
    vi.stubGlobal("sessionStorage", {
      getItem: () => { throw new DOMException("SecurityError"); },
      setItem: () => { throw new DOMException("QuotaExceededError"); },
      removeItem: () => { throw new DOMException("SecurityError"); },
    });
    expect(await launch()).toMatchObject({ ok: false });
    expect(await launch()).toEqual({ ok: true });
    expect(JSON.parse(bodies[1]!).clientId).toBe(JSON.parse(bodies[0]!).clientId);
  });

  it("«Цена изменилась» обновляет и catalog, и bootstrap в кэше", async () => {
    const { client, launch } = await setup([]);
    const freshStudio = JSON.parse(JSON.stringify({ ...studio, markup: 2 }));
    const freshBootstrap = { user: { id: "u1" }, catalog: freshStudio };
    client.setQueryData(["bootstrap"], { user: { id: "u1" }, catalog: studio, eventId: "e1" });
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/generations") return apiError(409, "price_changed");
      return new Response(JSON.stringify(freshBootstrap), { status: 200, headers: { "content-type": "application/json" } });
    }));
    expect(await launch()).toEqual({ ok: false, message: "Цена изменилась. Проверьте и запустите ещё раз" });
    expect(client.getQueryData(["catalog"])).toEqual(freshStudio);
    expect(client.getQueryData(["bootstrap"])).toMatchObject({ user: { id: "u1" }, catalog: freshStudio, eventId: "e1" });
  });

  it("перезагрузка вкладки пока POST в полёте (до catch): clientId уже в sessionStorage и переиспользуется, а при 422/201 стирается", async () => {
    const tabSaved = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => tabSaved.get(key) ?? null,
      setItem: (key: string, value: string) => void tabSaved.set(key, value),
      removeItem: (key: string) => void tabSaved.delete(key),
    };
    const { client, launch } = await setup([]);
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    client.setQueryData(["user"], { id: "user-anna" });

    // POST завис в полёте (ни ответа, ни catch).
    vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Promise<Response>(() => {});
    }));
    void launch();
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(1);
    const inFlightClientId = JSON.parse(bodies[0]!).clientId;
    // clientId должен быть записан в sessionStorage ДО завершения POST!
    expect(tabSaved.size).toBe(1);

    // Имитация перезагрузки вкладки прямо во время зависшего POST.
    vi.resetModules();
    const reloadBodies: string[] = [];
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      reloadBodies.push(String(init.body));
      return apiError(422, "invalid");
    }));
    const { promptBar: bar2 } = await import("@/features/prompt-bar/store");
    const { launchGeneration: launch2 } = await import("@/features/prompt-bar/launch");
    bar2.setUser("anna");
    bar2.setCatalog(studio);
    bar2.setPrompt("кот на подоконнике");
    const reloadedClient = new QueryClient();
    reloadedClient.setQueryData(["user"], { id: "user-anna" });

    // Первый повтор после перезагрузки обязан использовать тот же clientId.
    expect(await launch2(reloadedClient, bar2.get(), studio)).toMatchObject({ ok: false });
    expect(JSON.parse(reloadBodies[0]!).clientId).toBe(inFlightClientId);
    // После однозначного 4xx запись из sessionStorage удаляется.
    expect(tabSaved.size).toBe(0);

    // Следующий запуск получает новый clientId и после 201 тоже очищает sessionStorage.
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      reloadBodies.push(String(init.body));
      return accepted();
    }));
    expect(await launch2(reloadedClient, bar2.get(), studio)).toEqual({ ok: true });
    expect(JSON.parse(reloadBodies[1]!).clientId).not.toBe(inFlightClientId);
    expect(tabSaved.size).toBe(0);
  });
});
