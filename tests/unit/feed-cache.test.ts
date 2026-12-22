import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedPage, FeedTab, ImageFeedItem, VideoFeedItem } from "@shared/api/feed";
import { applyResult, FEED_TABS, feedItems, feedKeys, newer, prependPending, primeFeed, removeResult, returnResult, setFavorite, type FeedCache } from "@/features/feed/cache";
import { deleteResult } from "@/features/feed/useDeleteResult";

// Кэш ленты: новая или обновлённая карточка попадает во все подходящие вкладки, в том числе в «От агента».

const item = (n: number, patch: Partial<ImageFeedItem> = {}): ImageFeedItem => ({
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
  ...patch,
});

const emptyPage: FeedPage = { items: [], nextCursor: null };

/** Кэш, где все вкладки уже загружены (пусто): вставка видна без запросов к серверу. */
function loadedClient(): QueryClient {
  const client = new QueryClient();
  for (const tab of FEED_TABS) client.setQueryData<FeedCache>(feedKeys.tab(tab), { pages: [emptyPage], pageParams: [null] });
  return client;
}

const idsIn = (client: QueryClient, tab: FeedTab) => feedItems(client.getQueryData<FeedCache>(feedKeys.tab(tab))).map((i) => i.id);

const statusIn = (client: QueryClient, tab: FeedTab) => feedItems(client.getQueryData<FeedCache>(feedKeys.tab(tab))).map((i) => i.status);

describe("кэш ленты: конечное состояние не откатывается", () => {
  it("поздний ответ запуска не возвращает готовую карточку «в работу»", () => {
    const client = loadedClient();
    const pending = item(1);
    applyResult(client, { ...pending, status: "ready", thumbUrl: "/files/t" });
    prependPending(client, [pending]);

    expect(statusIn(client, "all")).toEqual(["ready"]);
    expect(statusIn(client, "images")).toEqual(["ready"]);
  });

  it("упавшая карточка тоже не возвращается «в работу»", () => {
    const client = loadedClient();
    const pending = item(1);
    applyResult(client, { ...pending, status: "failed", failure: { code: "timeout", message: "Генерация не уложилась в срок" } });
    applyResult(client, pending);
    expect(statusIn(client, "all")).toEqual(["failed"]);
  });

  it("перечитывание ленты, начатое до события «готово», не затирает готовую карточку", async () => {
    const client = new QueryClient();
    const pending = item(1);
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [pending], nextCursor: null }], pageParams: [null] });
    let answer!: (page: FeedPage) => void;
    const refetch = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("all"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answer = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });

    applyResult(client, { ...pending, status: "ready", thumbUrl: "/files/t" });
    answer({ items: [pending], nextCursor: null });
    await refetch;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(statusIn(client, "all")).toEqual(["ready"]);
  });

  it("перечитывание, начатое до запуска, не стирает новую карточку «в работе»", async () => {
    const client = new QueryClient();
    const old = item(1, { status: "ready" });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [old], nextCursor: null }], pageParams: [null] });
    let answer!: (page: FeedPage) => void;
    const refetch = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("all"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answer = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });

    prependPending(client, [item(2)]);
    answer({ items: [old], nextCursor: null });
    await refetch;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(statusIn(client, "all")).toEqual(["pending", "ready"]);
  });

  /** Перечитывание «Все», начатое до события, отвечает старым списком из одной `old`. */
  async function duringRefetch(client: QueryClient, old: ImageFeedItem, event: () => void) {
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [old], nextCursor: null }], pageParams: [null] });
    let answer!: (page: FeedPage) => void;
    const refetch = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("all"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answer = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });
    event();
    answer({ items: [old], nextCursor: null });
    await refetch;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("перечитывание, начатое до события, не стирает новую готовую работу («Вернуть»)", async () => {
    const client = new QueryClient();
    const old = item(1, { status: "ready" });
    const sheet = item(2, { status: "ready" });
    await duringRefetch(client, old, () => applyResult(client, sheet));
    expect(idsIn(client, "all")).toEqual([sheet.id, old.id]);
  });

  it("удалённая во время перечитывания готовая работа не воскресает", async () => {
    const client = new QueryClient();
    const old = item(1, { status: "ready" });
    const sheet = item(2, { status: "ready" });
    await duringRefetch(client, old, () => {
      applyResult(client, sheet);
      removeResult(client, sheet.id);
    });
    expect(idsIn(client, "all")).toEqual([old.id]);
  });

  it("аудит 49, L7: ответ ленты, начатый до события «удалено», не возвращает удалённую работу", async () => {
    const client = new QueryClient();
    const doomed = item(931, { status: "ready" });
    await duringRefetch(client, doomed, () => removeResult(client, doomed.id));
    expect(idsIn(client, "all")).toEqual([]);
  });

  it("аудит 49, L7: «Вернуть» до конца перечитывания — работа остаётся", async () => {
    const client = new QueryClient();
    const back = item(932, { status: "ready" });
    await duringRefetch(client, back, () => {
      removeResult(client, back.id);
      returnResult(client, back);
    });
    expect(idsIn(client, "all")).toEqual([back.id]);
  });
});

describe("кэш ленты: избранное с другого устройства", () => {
  it("снятое сердечко убирает карточку из «Избранного», в «Все» она остаётся", () => {
    const client = loadedClient();
    const favorite = item(1, { status: "ready", isFavorite: true });
    applyResult(client, favorite);
    expect(idsIn(client, "favorites")).toEqual([favorite.id]);

    applyResult(client, { ...favorite, isFavorite: false });
    expect(idsIn(client, "favorites")).toEqual([]);
    expect(idsIn(client, "all")).toEqual([favorite.id]);
  });

  it("старая работа, добавленная в избранное в другой вкладке, встаёт в начало «Избранного» даже при nextCursor !== null", () => {
    const client = new QueryClient();
    const newerA = item(950, { status: "ready", isFavorite: true });
    const newerB = item(940, { status: "ready", isFavorite: true });
    client.setQueryData<FeedCache>(feedKeys.tab("favorites"), {
      pages: [{ items: [newerA, newerB], nextCursor: "2026-10-31 10:00:00+00|00000000-0000-7000-8000-000000000940" }],
      pageParams: [null],
    });

    const older = item(910, { status: "ready", isFavorite: true });
    applyResult(client, older);
    expect(idsIn(client, "favorites")).toEqual([older.id, newerA.id, newerB.id]);
  });

  it("просроченное избранное видео попадает в «Избранное» на клиенте так же, как на сервере", () => {
    const client = new QueryClient();
    const newerA = item(951, { status: "ready", isFavorite: true });
    client.setQueryData<FeedCache>(feedKeys.tab("favorites"), {
      pages: [{ items: [newerA], nextCursor: "2026-10-31 10:00:00+00|00000000-0000-7000-8000-000000000951" }],
      pageParams: [null],
    });

    const expiredOldVideo: VideoFeedItem = {
      ...item(911, { status: "ready", isFavorite: true }),
      kind: "video",
      durationMs: 5000,
      hasAudio: null,
      clipUrl: null,
      videoUrl: null,
      lastFrameReady: false,
      fileExpired: true,
      videoExpiresAt: "2026-10-31T10:00:00.000Z",
    };
    applyResult(client, expiredOldVideo);
    expect(idsIn(client, "favorites")).toEqual([expiredOldVideo.id, newerA.id]);
  });

  it("обновление уже присутствующей карточки в «Избранном» меняет её на месте, не поднимая наверх", () => {
    const client = new QueryClient();
    const first = item(952, { status: "ready", isFavorite: true });
    const second = item(953, { status: "ready", isFavorite: true, thumbUrl: "/files/old" });
    client.setQueryData<FeedCache>(feedKeys.tab("favorites"), {
      pages: [{ items: [first, second], nextCursor: null }],
      pageParams: [null],
    });
    applyResult(client, { ...second, thumbUrl: "/files/new" });
    expect(idsIn(client, "favorites")).toEqual([first.id, second.id]);
    expect(feedItems(client.getQueryData<FeedCache>(feedKeys.tab("favorites")))[1]!.thumbUrl).toBe("/files/new");
  });

  it("переключение сердечка во время фонового запроса вкладки переприменяется после его завершения", async () => {
    const client = new QueryClient();
    const card = item(954, { status: "ready", isFavorite: false });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [card], nextCursor: null }], pageParams: [null] });
    client.setQueryData<FeedCache>(feedKeys.tab("favorites"), { pages: [emptyPage], pageParams: [null] });
    let answerAll!: (page: FeedPage) => void;
    let answerFav!: (page: FeedPage) => void;
    const refetchAll = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("all"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answerAll = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });
    const refetchFav = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("favorites"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answerFav = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });

    setFavorite(client, card.id, true);
    answerAll({ items: [card], nextCursor: null });
    answerFav(emptyPage);
    await Promise.all([refetchAll, refetchFav]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all")))[0]!.isFavorite).toBe(true);
    expect(idsIn(client, "favorites")).toEqual([card.id]);
  });

  it("двойное переключение сердечка во время фонового запроса оставляет последнее состояние", async () => {
    const client = new QueryClient();
    const card = item(955, { status: "ready", isFavorite: false });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [card], nextCursor: null }], pageParams: [null] });
    client.setQueryData<FeedCache>(feedKeys.tab("favorites"), { pages: [emptyPage], pageParams: [null] });
    let answerAll!: (page: FeedPage) => void;
    const refetchAll = client.fetchInfiniteQuery({
      queryKey: feedKeys.tab("all"),
      queryFn: () => new Promise<FeedPage>((resolve) => (answerAll = resolve)),
      initialPageParam: null as string | null,
      getNextPageParam: (last: FeedPage) => last.nextCursor,
      staleTime: 0,
    });

    setFavorite(client, card.id, true);
    setFavorite(client, card.id, false);
    answerAll({ items: [{ ...card, isFavorite: true }], nextCursor: null });
    await refetchAll;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(feedItems(client.getQueryData<FeedCache>(feedKeys.tab("all")))[0]!.isFavorite).toBe(false);
    expect(idsIn(client, "favorites")).toEqual([]);
  });

  it("primeFeed очищает список удалённых id (например при смене пользователя)", () => {
    const client = loadedClient();
    const work = item(960, { status: "ready" });
    removeResult(client, work.id);
    applyResult(client, work);
    expect(idsIn(client, "all")).toEqual([]);

    primeFeed(client, emptyPage);
    applyResult(client, work);
    expect(idsIn(client, "all")).toEqual([work.id]);
  });
});

describe("удаление работы", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("событие об удалённой работе (сердечко из другой вкладки) не возвращает её в ленту", async () => {
    const client = loadedClient();
    // Пометка удалённой живёт, пока открыта вкладка: свой номер, чтобы не задеть соседние тесты.
    const doomed = item(901, { status: "ready" });
    applyResult(client, doomed);
    removeResult(client, doomed.id);
    applyResult(client, { ...doomed, isFavorite: true });
    expect(idsIn(client, "all")).toEqual([]);
    expect(idsIn(client, "favorites")).toEqual([]);
  });

  it("ответ ленты, начатый до удаления, не возвращает удалённую карточку", async () => {
    const doomed = item(1, { status: "ready" });
    const client = new QueryClient();
    const key = feedKeys.tab("all");
    client.setQueryData<FeedCache>(key, { pages: [{ items: [doomed], nextCursor: null }], pageParams: [null] });
    let answerStale: (page: FeedCache) => void = () => undefined;
    const stale = new Promise<FeedCache>((resolve) => (answerStale = resolve));
    const fresh: FeedCache = { pages: [emptyPage], pageParams: [null] };
    const queryFn = vi.fn().mockReturnValueOnce(stale).mockResolvedValue(fresh);
    void client.fetchQuery({ queryKey: key, queryFn }).catch(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ deleted: true }), { status: 200 })));

    await deleteResult(client, doomed);
    answerStale({ pages: [{ items: [doomed], nextCursor: null }], pageParams: [null] });
    await vi.waitFor(() => expect(client.isFetching({ queryKey: key })).toBe(0));
    expect(idsIn(client, "all")).toEqual([]);
  });

  it("работу уже удалили в другом месте: карточка не возвращается, «Вернуть» не предлагаем", async () => {
    const client = new QueryClient();
    const gone = item(1, { status: "ready" });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [gone], nextCursor: null }], pageParams: [null] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not_found", message: "Не найдено" }), { status: 404 })));
    await expect(deleteResult(client, gone)).resolves.toBe("already_gone");
    expect(idsIn(client, "all")).toEqual([]);
  });

  it("ответ на удаление потерялся, а сервер удалил: карточка не возвращается призраком, «Вернуть» предлагаем", async () => {
    const client = new QueryClient();
    const doomed = item(1, { status: "ready" });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [doomed], nextCursor: null }], pageParams: [null] });
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "DELETE") throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ error: "not_found", message: "Не найдено" }), { status: 404 });
    }));
    await expect(deleteResult(client, doomed)).resolves.toBe("deleted");
    expect(idsIn(client, "all")).toEqual([]);
  });

  it("ответ на удаление потерялся, а работа на месте: карточка возвращается, подсказка про связь", async () => {
    const client = new QueryClient();
    const kept = item(1, { status: "ready" });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [kept], nextCursor: null }], pageParams: [null] });
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === "DELETE") throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(kept), { status: 200 });
    }));
    await expect(deleteResult(client, kept)).rejects.toThrow("Нет связи");
    expect(idsIn(client, "all")).toEqual([kept.id]);
  });

  it("ответ на удаление потерялся и проверка тоже не прошла: неизвестно — карточка возвращается, подсказка про связь", async () => {
    const client = new QueryClient();
    const kept = item(1, { status: "ready" });
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages: [{ items: [kept], nextCursor: null }], pageParams: [null] });
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    await expect(deleteResult(client, kept)).rejects.toThrow("Нет связи");
    expect(idsIn(client, "all")).toEqual([kept.id]);
  });

  it("удалили на другом устройстве: открытый просмотр этой работы и соседи перечитываются, а не показывают её дальше", async () => {
    const client = new QueryClient();
    const doomed = item(1, { status: "ready" });
    client.setQueryData(["result", doomed.id], doomed);
    client.setQueryData(["result-neighbors", "all", "x"], { prev: doomed, next: null });
    const viewerFn = vi.fn().mockResolvedValue(doomed);
    const neighborsFn = vi.fn().mockResolvedValue({ prev: null, next: null });
    const viewer = new QueryObserver(client, { queryKey: ["result", doomed.id], queryFn: viewerFn, staleTime: Infinity });
    const neighbors = new QueryObserver(client, { queryKey: ["result-neighbors", "all", "x"], queryFn: neighborsFn, staleTime: Infinity });
    const unsubscribe = [viewer.subscribe(() => undefined), neighbors.subscribe(() => undefined)];

    removeResult(client, doomed.id);
    await vi.waitFor(() => expect(viewerFn).toHaveBeenCalled());
    expect(neighborsFn).toHaveBeenCalled();
    unsubscribe.forEach((stop) => stop());
  });
});

describe("кэш ленты: позднее видео и старый ответ", () => {
  it("старый ответ «не получилось» не возвращает готовую работу в ошибку; ошибка становится готовой", () => {
    // Работа № 1 удалена тестами выше, а удалённую событие не возвращает: свой номер.
    const failed = item(902, { status: "failed", failure: { code: "timeout", message: "Генерация не уложилась в срок" } });
    const ready = item(902, { status: "ready", thumbUrl: "/files/t" });
    expect(newer(ready, failed)).toBe(ready);
    expect(newer(failed, ready)).toBe(ready);

    const client = loadedClient();
    client.setQueryData(["result", ready.id], ready);
    applyResult(client, ready);
    applyResult(client, failed);
    expect(statusIn(client, "all")).toEqual(["ready"]);
    expect(client.getQueryData<ImageFeedItem>(["result", ready.id])?.status).toBe("ready");
  });
});

describe("кэш ленты: работа из глубины ленты", () => {
  /** «Все» с двумя загруженными страницами и третьей впереди. */
  function deepClient(): QueryClient {
    const client = new QueryClient();
    const pages: FeedPage[] = [
      { items: [item(9, { status: "ready" }), item(8, { status: "ready" })], nextCursor: "c1" },
      { items: [item(6, { status: "ready" }), item(4, { status: "ready" })], nextCursor: "c2" },
    ];
    client.setQueryData<FeedCache>(feedKeys.tab("all"), { pages, pageParams: [null, "c1"] });
    return client;
  }

  it("«Вернуть» ставит работу со второй страницы на её место", () => {
    const client = deepClient();
    applyResult(client, item(5, { status: "ready" }));
    expect(idsIn(client, "all")).toEqual([9, 8, 6, 5, 4].map((n) => item(n).id));
  });

  it("работа старше всех загруженных не вставляется — придёт с подгрузкой", () => {
    const client = deepClient();
    applyResult(client, item(2, { status: "ready" }));
    expect(idsIn(client, "all")).toEqual([9, 8, 6, 4].map((n) => item(n).id));
  });

  it("неудачное удаление возвращает работу со второй страницы", async () => {
    const client = deepClient();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "internal", message: "Сбой" }), { status: 500 })));
    await expect(deleteResult(client, item(6, { status: "ready" }))).rejects.toThrow();
    vi.unstubAllGlobals();
    expect(idsIn(client, "all")).toEqual([9, 8, 6, 4].map((n) => item(n).id));
  });
});
