import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feedItems, feedKeys, type FeedCache } from "@/features/feed/cache";
import { connectEvents } from "@/lib/events";
import { isSendingItem, mergeSending, sendingState, startSending } from "@/features/feed/sending";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { creditHistoryKey, refreshWallet } from "@/lib/wallet";

// Живые события: после закрытого потока перечитываем пропущенное, только когда новое соединение открылось;
// кончился вход — уводим на вход, а не переподключаемся по кругу.

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  private listeners = new Map<string, Array<(event: { data?: string; lastEventId?: string }) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: { data?: string; lastEventId?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  emit(type: string, data?: unknown, lastEventId = "") {
    if (type === "open") this.readyState = 1;
    if (type === "error") this.readyState = FakeEventSource.CLOSED;
    for (const listener of this.listeners.get(type) ?? []) listener(data === undefined ? {} : { data: JSON.stringify(data), lastEventId });
  }
}

const latest = () => FakeEventSource.instances.at(-1)!;
const meResponse = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

const feedItem = (n: number) => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  generationId: "00000000-0000-7000-8000-000000000999",
  status: "pending",
  kind: "image",
  width: 1024,
  height: 1024,
  thumbhash: null,
  thumbUrl: null,
  previewUrl: null,
  isFavorite: false,
  modelId: "gpt-image-2.5-flare",
  prompt: "яблоко",
  failure: null,
  createdAt: "2026-10-31T10:00:00.000Z",
});
const idsInAll = () => feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all"))).map((item) => item.id);

let client: QueryClient;
let assign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  assign = vi.fn();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getElementById: () => null,
    querySelector: () => null,
  });
  vi.stubGlobal("location", { pathname: "/", search: "", assign });
  client = new QueryClient();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("живые события", () => {
  it("«Вернуть» в другой вкладке: работа возвращается и сюда, удалённую обычное обновление по-прежнему не возвращает", () => {
    const work = { ...feedItem(903), status: "ready" };
    client.setQueryData(feedKeys.tab("all"), { pages: [{ items: [work], nextCursor: null }], pageParams: [null] });
    const disconnect = connectEvents(client);
    latest().emit("result-deleted", { id: work.id });
    latest().emit("result", { ...work, isFavorite: true });
    expect(idsInAll()).toEqual([]);
    latest().emit("result-restored", work);
    expect(idsInAll()).toEqual([work.id]);
    disconnect();
  });

  it("«Вернуть» в другой вкладке: просмотр, запомнивший «не найдено», снова видит работу, «Избранное» перечитывается", async () => {
    const work = { ...feedItem(904), status: "ready", isFavorite: true };
    await client.fetchQuery({ queryKey: ["result", work.id], queryFn: () => Promise.reject(new Error("404")), retry: false }).catch(() => undefined);
    const refetch = vi.spyOn(client, "refetchQueries");
    const disconnect = connectEvents(client);
    latest().emit("result-deleted", { id: work.id });
    latest().emit("result-restored", work);
    expect(client.getQueryData(["result", work.id])).toEqual(work);
    expect(refetch).toHaveBeenCalledWith({ queryKey: feedKeys.tab("favorites") });
    disconnect();
  });

  it("событие генерации: подробности открытой генерации перечитываются — цена позднего видео узнаёт о возврате", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("generation", { id: "g1", status: "failed", refunded: 40, error: null });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["generation", "g1"] });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["generation"] });
    disconnect();
  });

  it("событие генерации, пока первое чтение подробностей ещё в пути: его старый ответ не остаётся — подробности читаются заново", async () => {
    const answers: Array<(price: number) => void> = [];
    const details = new QueryObserver(client, {
      queryKey: ["generation", "g1"],
      queryFn: () => new Promise<{ price: number }>((resolve) => answers.push((price) => resolve({ price }))),
      staleTime: Infinity,
    });
    const stop = details.subscribe(() => undefined);
    const disconnect = connectEvents(client);
    latest().emit("generation", { id: "g1", status: "failed", refunded: 40, error: null });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]!(40);
    answers[1]!(0);
    await vi.waitFor(() => expect(client.getQueryData(["generation", "g1"])).toEqual({ price: 0 }));
    stop();
    disconnect();
  });

  it("после закрытого потока: перечитывание — когда новое соединение открылось, не раньше", async () => {
    vi.stubGlobal("fetch", meResponse(200, { user: { id: "u", roles: [] } }));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("open");
    // Переписка поддержки перечитывается после отмены первого чтения — на шаг позже остального.
    await vi.advanceTimersByTimeAsync(0);
    invalidate.mockClear();

    latest().emit("error");
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(invalidate).not.toHaveBeenCalled();

    latest().emit("open");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["balance"] });
    disconnect();
  });

  it("первое подключение — с номером события из стартового ответа: пропущенное дошлёт сервер, лишних запросов нет", () => {
    client.setQueryData(["bootstrap"], { eventId: "5" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    expect(latest().url).toBe("/api/events?lastEventId=5");
    latest().emit("open");
    expect(invalidate).not.toHaveBeenCalled();
    disconnect();
  });

  it("номера нет (стартовый ответ без него) — ленту и баланс перечитываем, когда поток открылся", () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    expect(latest().url).toBe("/api/events");
    latest().emit("open");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["feed"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["balance"] });
    disconnect();
  });

  it("после закрытого потока новое соединение просит с последнего полученного номера, без своего перечитывания", async () => {
    vi.stubGlobal("fetch", meResponse(200, { user: { id: "u", roles: [] } }));
    client.setQueryData(["bootstrap"], { eventId: "5" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("open");
    latest().emit("balance", { balance: 10 }, "9");
    invalidate.mockClear();
    latest().emit("error");
    await vi.advanceTimersByTimeAsync(3000);
    expect(latest().url).toBe("/api/events?lastEventId=9");
    latest().emit("open");
    expect(invalidate).not.toHaveBeenCalled();
    disconnect();
  });

  it("событие balance обновляет баланс и инвалидирует историю кредитов", () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("balance", { balance: 250, expiring: { amount: 100, expiresAt: "2026-12-31T00:00:00.000Z" } }, "12");
    expect(client.getQueryData(queryKeys.balance)).toBe(250);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: creditHistoryKey });
    disconnect();
  });

  it("вход кончился (401) — страница открывается заново с формой входа, без круга переподключений", async () => {
    vi.stubGlobal("fetch", meResponse(401, {}));
    const disconnect = connectEvents(client);
    latest().emit("open");
    latest().emit("error");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(assign).toHaveBeenCalledWith("/");
    expect(FakeEventSource.instances).toHaveLength(1);
    disconnect();
  });

  it("сервер не отвечает — переподключение позже, на вход не уводим", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const disconnect = connectEvents(client);
    latest().emit("error");
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(assign).not.toHaveBeenCalled();
    disconnect();
  });

  it("вернулись во вкладку, поток будто открыт, а карточки «в работе» есть — ленту перечитываем: спящий телефон теряет события молча", () => {
    const pending = { id: "00000000-0000-7000-8000-000000000001", status: "pending" };
    client.setQueryData(["feed", "all"], { pages: [{ items: [pending], nextCursor: null }], pageParams: [null] });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("open");
    invalidate.mockClear();

    const onVisible = vi.mocked(document.addEventListener).mock.calls.find(([type]) => type === "visibilitychange")![1] as () => void;
    onVisible();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["feed"] });
    expect(FakeEventSource.instances).toHaveLength(1);
    disconnect();
  });

  it("вернулись во вкладку спустя много часов — лента и просмотр перечитываются: ссылки на файлы живут сутки; частое переключение запросов не шлёт", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ unread: 0 }), { status: 200 })));
    vi.setSystemTime(new Date("2026-11-05T10:00:00Z"));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const disconnect = connectEvents(client);
    latest().emit("open");
    invalidate.mockClear();
    const onVisible = vi.mocked(document.addEventListener).mock.calls.find(([type]) => type === "visibilitychange")![1] as () => void;

    vi.setSystemTime(new Date("2026-11-05T13:00:00Z"));
    onVisible();
    expect(invalidate).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-11-05T17:00:00Z"));
    onVisible();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["feed"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["result"] });
    // В подробностях генерации — ссылки на референсы: миниатюры и «Повторить» не должны нести мёртвые.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["generation"] });

    invalidate.mockClear();
    vi.setSystemTime(new Date("2026-11-05T17:05:00Z"));
    onVisible();
    expect(invalidate).not.toHaveBeenCalled();
    disconnect();
  });

  it("запоздалый ответ баланса, начатый до события balance, не перетирает число из события", async () => {
    let answer!: (balance: number) => void;
    const disconnect = connectEvents(client);
    const reading = client.fetchQuery({ queryKey: ["balance"], queryFn: () => new Promise<number>((resolve) => (answer = resolve)) });
    latest().emit("balance", { balance: 150, reason: "refund" });
    answer(100);
    await reading.catch(() => undefined);
    expect(client.getQueryData(["balance"])).toBe(150);
    disconnect();
  });

  it("прямое чтение кошелька, начатое до события balance, не перетирает ни баланс, ни кредиты со сроком", async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    const disconnect = connectEvents(client);
    const reading = refreshWallet(client);
    await vi.advanceTimersByTimeAsync(1);
    const expiring = { amount: 300, expiresAt: "2026-11-06T03:00:00.000Z" };
    latest().emit("balance", { balance: 150, reason: "grant", expiring });
    answer(new Response(JSON.stringify({ balance: 100, expiring: { amount: 0, expiresAt: expiring.expiresAt } }), { status: 200, headers: { "content-type": "application/json" } }));
    await expect(reading).resolves.toEqual({ balance: 150, expiring });
    expect(client.getQueryData(["balance"])).toBe(150);
    expect(client.getQueryData(queryKeys.expiring)).toEqual(expiring);
    disconnect();
  });

  it("два частых события catalog: первый запрос отменяется, а запоздалый старый ответ не затирает свежий каталог", async () => {
    // Прогреваем первый старт bootstrap (как AuthGate в приложении), чтобы последующие вызовы шли в сеть.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ catalog: { models: [{ id: "init" }] } }), { status: 200 })),
    );
    await fetchBootstrap();

    const calls: Array<{ signal?: AbortSignal | null; resolve: (response: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((resolve) => {
          calls.push({ signal: init?.signal, resolve });
        });
      }),
    );

    const disconnect = connectEvents(client);
    latest().emit("catalog", {});
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.signal?.aborted).toBe(false);

    latest().emit("catalog", {});
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    // Первый запрос получил сигнал отмены.
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[1]!.signal?.aborted).toBe(false);

    // Второй ответ пришёл раньше и положил свежий каталог.
    const freshCatalog = { models: [{ id: "fresh-v2" }] };
    const staleCatalog = { models: [{ id: "stale-v1" }] };
    calls[1]!.resolve(new Response(JSON.stringify({ catalog: freshCatalog }), { status: 200 }));
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.catalog)).toEqual(freshCatalog));

    // Даже если первый ответ проигнорировал abort и пришёл позже — в кэше остаётся свежий каталог.
    calls[0]!.resolve(new Response(JSON.stringify({ catalog: staleCatalog }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(client.getQueryData(queryKeys.catalog)).toEqual(freshCatalog);

    disconnect();
  });

  it("disconnect отменяет идущий запрос каталога и не даёт ему записать данные в кэш", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ catalog: { models: [{ id: "init" }] } }), { status: 200 })),
    );
    await fetchBootstrap();

    let signal: AbortSignal | null | undefined;
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal;
        return new Promise<Response>((resolve) => (resolveFetch = resolve));
      }),
    );

    const disconnect = connectEvents(client);
    latest().emit("catalog", {});
    await vi.waitFor(() => expect(resolveFetch).toBeDefined());
    disconnect();
    expect(signal?.aborted).toBe(true);

    resolveFetch(new Response(JSON.stringify({ catalog: { models: [{ id: "late" }] } }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(client.getQueryData(queryKeys.catalog)).toBeUndefined();
  });

  it("событие resync обновляет каталог и снимает generationBlocked в bootstrap", async () => {
    const emptyCatalog = { models: [], video: { models: [] } };
    const freshCatalog = { models: [{ id: "gpt-image-2.5-flare" }], video: { models: [] } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ catalog: freshCatalog }), { status: 200 })),
    );
    await fetchBootstrap();

    client.setQueryData(queryKeys.catalog, emptyCatalog);
    client.setQueryData(queryKeys.bootstrap, {
      eventId: "5",
      catalog: emptyCatalog,
      generationBlocked: { code: "no_key_set", message: "Нет набора ключей" },
    });

    const disconnect = connectEvents(client);
    latest().emit("resync", {}, "6");

    await vi.waitFor(() => expect(client.getQueryData(queryKeys.catalog)).toEqual(freshCatalog));
    expect(client.getQueryData<{ catalog: unknown; generationBlocked?: unknown }>(queryKeys.bootstrap)).toMatchObject({
      catalog: freshCatalog,
      generationBlocked: undefined,
    });
    disconnect();
  });
});

describe("живые события и карточки «Отправляем»", () => {
  it("карточка своего запуска (clientId в событии) встаёт на место временной без кадра с дублем; clientId в кэш не попадает", () => {
    const clientId = "cccccccc-0000-4000-8000-000000000000";
    for (const tab of ["all", "images", "videos", "favorites"] as const)
      client.setQueryData(feedKeys.tab(tab), { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    const handle = startSending(client, { kind: "image", modelId: "gpt-image-2.5-flare", count: 1, aspect: "1:1" }, clientId);
    const frames: number[] = [];
    const stop = client.getQueryCache().subscribe(() => {
      frames.push(mergeSending("all", feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all"))), sendingState()).items.length);
    });
    const disconnect = connectEvents(client);
    const work = feedItem(905);
    latest().emit("result", { ...work, clientId });
    stop();
    expect(Math.max(...frames)).toBe(1);
    const all = feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all")));
    expect(all).toHaveLength(1);
    expect(all[0]).not.toHaveProperty("clientId");
    const merged = mergeSending("all", all, sendingState());
    expect(merged.items.some(isSendingItem)).toBe(false);
    expect(merged.keyOf(work.id)).toMatch(/^sending:/);
    handle.settle(null);
    disconnect();
  });
});
