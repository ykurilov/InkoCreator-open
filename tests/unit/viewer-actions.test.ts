import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedItem, FeedPage, ImageFeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { applyResult, feedItems, feedKeys, feedQueryOptions, type FeedCache } from "@/features/feed/cache";
import { promptBar } from "@/features/prompt-bar/store";
import { addResultAsFrame } from "@/features/references/frames";
import { addAsFrame, continueFromLastFrame, repeatGeneration, repeatWork, toggleFavorite } from "@/features/viewer/actions";
import { currentNeighbors, neighborsFromCache, viewerKeys, viewerResultQueryOptions } from "@/features/viewer/queries";

// Места кадров — работа V5: здесь addResultAsFrame подменён, проверяется только то, как просмотр его зовёт.
vi.mock("@/features/references/frames", () => ({ addResultAsFrame: vi.fn(async () => undefined) }));

// Просмотр без браузера: избранное сразу в кэше и откат при ошибке, «Повторить» заполняет панель,
// соседи берутся из загруженной ленты, пока она точно их знает.

const item = (n: number, patch: Partial<ImageFeedItem> = {}): ImageFeedItem => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  generationId: "00000000-0000-7000-8000-000000000999",
  status: "ready",
  kind: "image",
  width: 1024,
  height: 1024,
  thumbhash: null,
  thumbUrl: "/files/t",
  previewUrl: "/files/p",
  isFavorite: false,
  modelId: "gpt-image-2.5-flare",
  prompt: "яблоко",
  failure: null,
  createdAt: "2026-10-31T10:00:00.000Z",
  ...patch,
});

function clientWith(tabs: { all?: FeedPage[]; favorites?: FeedPage[] }): QueryClient {
  const client = new QueryClient();
  for (const [tab, pages] of Object.entries(tabs)) {
    client.setQueryData<FeedCache>(feedKeys.tab(tab as "all"), { pages, pageParams: pages.map(() => null) });
  }
  return client;
}

const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

beforeEach(() => vi.mocked(addResultAsFrame).mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("toggleFavorite", () => {
  it("сразу меняет кэш и шлёт PUT", async () => {
    const card = item(1);
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [], nextCursor: null }] });
    const fetch = respond(200, { isFavorite: true });
    vi.stubGlobal("fetch", fetch);
    const done = toggleFavorite(client, card, true);
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites"))).map((i) => i.id)).toEqual([card.id]);
    await done;
    expect(fetch).toHaveBeenCalledWith(`/api/results/${card.id}/favorite`, expect.objectContaining({ method: "PUT" }));
    expect(client.getQueryData<FeedItem>(viewerKeys.result(card.id))?.isFavorite).toBe(true);
  });

  it("ошибка сервера — откат и исключение", async () => {
    const card = item(1, { isFavorite: true });
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [card], nextCursor: null }] });
    vi.stubGlobal("fetch", respond(500, { error: "internal", message: "Что-то пошло не так" }));
    await expect(toggleFavorite(client, card, false)).rejects.toThrow();
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(true);
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites"))).map((i) => i.id)).toEqual([card.id]);
    expect(client.getQueryData<FeedItem>(viewerKeys.result(card.id))?.isFavorite).toBe(true);
  });

  it("ответ вкладки, запрошенный до нажатия, не возвращает снятое сердечко; вкладка перечитывается после", async () => {
    const card = item(1, { isFavorite: true });
    const client = clientWith({ favorites: [{ items: [card], nextCursor: null }] });
    const page = (items: FeedItem[]) => new Response(JSON.stringify({ items, nextCursor: null }), { status: 200 });
    let answerStale: (response: Response) => void = () => {};
    let favoritesNow: FeedItem[] = [card];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/favorite")) {
          favoritesNow = [];
          return new Response(JSON.stringify({ isFavorite: false }), { status: 200 });
        }
        if (url === "/api/feed?tab=favorites" && favoritesNow.length > 0) return new Promise<Response>((resolve) => (answerStale = resolve));
        expect(init?.method ?? "GET").toBe("GET");
        return page(favoritesNow);
      }),
    );
    // Вкладка на экране (как useInfiniteQuery); её открыли — она перечитывается; ответ ещё в пути, а сердечко уже сняли.
    const stop = new InfiniteQueryObserver(client, feedQueryOptions("favorites")).subscribe(() => {});
    const refreshing = client.refetchQueries({ queryKey: feedKeys.tab("favorites") });
    await vi.waitFor(() => expect(client.isFetching({ queryKey: feedKeys.tab("favorites") })).toBe(1));
    const done = toggleFavorite(client, card, false);
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites")))).toEqual([]);
    answerStale(page([card]));
    await Promise.all([done, refreshing]);
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites")))).toEqual([]);
    stop();
  });

  it("ответ просмотра, запрошенный до нажатия, не возвращает снятое сердечко; просмотр перечитывается после", async () => {
    const card = item(1);
    const client = new QueryClient();
    client.setQueryData(viewerKeys.result(card.id), card);
    let answerStale: (response: Response) => void = () => {};
    let favoriteNow = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/favorite")) {
          favoriteNow = true;
          return new Response(JSON.stringify({ isFavorite: true }), { status: 200 });
        }
        if (!favoriteNow) return new Promise<Response>((resolve) => (answerStale = resolve));
        return new Response(JSON.stringify({ ...card, isFavorite: true }), { status: 200 });
      }),
    );
    const refreshing = client.fetchQuery({ ...viewerResultQueryOptions(client, card.id), staleTime: 0 });
    await vi.waitFor(() => expect(client.isFetching({ queryKey: viewerKeys.result(card.id) })).toBe(1));
    const done = toggleFavorite(client, card, true);
    answerStale(new Response(JSON.stringify(card), { status: 200 }));
    await Promise.all([done, refreshing.catch(() => undefined)]);
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryData<FeedItem>(viewerKeys.result(card.id))?.isFavorite).toBe(true);
  });

  it("двойной клик сериализует запросы по resultId: DELETE не уходит раньше завершения PUT", async () => {
    const card = item(1, { isFavorite: false });
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [], nextCursor: null }] });
    const sent: Array<{ method: string; resolve: (res: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            sent.push({ method: init?.method ?? "GET", resolve });
          }),
      ),
    );

    const first = toggleFavorite(client, card, true);
    const second = toggleFavorite(client, { ...card, isFavorite: true }, false);

    // Пока первый PUT в пути, второй DELETE ещё не отправлен, а UI уже показывает последнее нажатие (false).
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.method).toBe("PUT");
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(false);

    sent[0]!.resolve(new Response(JSON.stringify({ isFavorite: true }), { status: 200 }));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.method).toBe("DELETE");

    sent[1]!.resolve(new Response(JSON.stringify({ isFavorite: false }), { status: 200 }));
    await Promise.all([first, second]);
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(false);
    expect(client.getQueryData<FeedItem>(viewerKeys.result(card.id))?.isFavorite).toBe(false);
  });

  it("если при двойном клике оба запроса упали — UI остаётся в исходном состоянии, а не перевёрнутом", async () => {
    const card = item(1, { isFavorite: false });
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [], nextCursor: null }] });
    const sent: Array<{ method: string; resolve: (res: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            sent.push({ method: init?.method ?? "GET", resolve });
          }),
      ),
    );

    const first = toggleFavorite(client, card, true);
    const second = toggleFavorite(client, { ...card, isFavorite: true }, false);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    sent[0]!.resolve(new Response(JSON.stringify({ error: "internal", message: "Сбой 1" }), { status: 500 }));

    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.method).toBe("DELETE");
    sent[1]!.resolve(new Response(JSON.stringify({ error: "internal", message: "Сбой 2" }), { status: 500 }));

    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toThrow("Сбой 2");
    // Исходно было false, оба запроса упали — UI откатывается к исходному false (НЕ true!).
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(false);
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites")))).toEqual([]);
    expect(client.getQueryData<FeedItem>(viewerKeys.result(card.id))?.isFavorite).toBe(false);
  });

  it("если первый клик успел, а второй упал — UI откатывается к подтверждённому состоянию первого клика", async () => {
    const card = item(1, { isFavorite: false });
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [], nextCursor: null }] });
    const sent: Array<{ method: string; resolve: (res: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            sent.push({ method: init?.method ?? "GET", resolve });
          }),
      ),
    );

    const first = toggleFavorite(client, card, true);
    const second = toggleFavorite(client, { ...card, isFavorite: true }, false);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    sent[0]!.resolve(new Response(JSON.stringify({ isFavorite: true }), { status: 200 }));

    await vi.waitFor(() => expect(sent).toHaveLength(2));
    sent[1]!.resolve(new Response(JSON.stringify({ error: "internal", message: "Сбой DELETE" }), { status: 500 }));

    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toThrow("Сбой DELETE");
    // Первый PUT успел на сервере (true), DELETE упал → откатываем UI к true!
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(true);
    expect(feedItems(client.getQueryData(feedKeys.tab("favorites"))).map((i) => i.id)).toEqual([card.id]);
  });

  it("три быстрых клика (true → false → true) схлопываются: после успешного PUT лишние запросы не шлются", async () => {
    const card = item(1, { isFavorite: false });
    const client = clientWith({ all: [{ items: [card], nextCursor: null }], favorites: [{ items: [], nextCursor: null }] });
    const sent: Array<{ method: string; resolve: (res: Response) => void }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            sent.push({ method: init?.method ?? "GET", resolve });
          }),
      ),
    );

    const p1 = toggleFavorite(client, card, true);
    const p2 = toggleFavorite(client, { ...card, isFavorite: true }, false);
    const p3 = toggleFavorite(client, card, true);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.method).toBe("PUT");
    sent[0]!.resolve(new Response(JSON.stringify({ isFavorite: true }), { status: 200 }));

    await Promise.all([p1, p2, p3]);
    // Итоговое желаемое состояние true уже подтверждено первым PUT — лишний DELETE+PUT не нужны.
    expect(sent).toHaveLength(1);
    expect(feedItems(client.getQueryData(feedKeys.tab("all")))[0]!.isFavorite).toBe(true);
  });
});

describe("repeatGeneration", () => {
  it("берёт подробности генерации и заполняет панель промпта", async () => {
    const details: GenerationDetails = {
      id: item(0).generationId,
      kind: "image",
      status: "completed",
      prompt: "полный запрос",
      modelId: "nano-banana-pro",
      params: { resolution: "2K", aspect: "16:9", width: 2048, height: 1152 },
      count: 3,
      priceTotal: 300,
      refunded: 0,
      createdAt: "2026-10-31T10:00:00.000Z",
      error: null,
      references: [],
      results: [],
      upscales: [],
    };
    vi.stubGlobal("fetch", respond(200, details));
    await repeatGeneration(new QueryClient(), details.id);
    expect(promptBar.get()).toMatchObject({ prompt: "полный запрос", modelId: "nano-banana-pro", aspect: "16:9", count: 3 });
  });
});

describe("repeatGeneration: видео", () => {
  it("заполняет панель в режиме «Видео»: запрос, модель, параметры и кадры", async () => {
    const frame = (id: string, source: "upload" | "result" | "video_frame", width: number, height: number) => ({
      id,
      kind: "image" as const,
      thumbUrl: `/files/${id}`,
      source,
      width,
      height,
      durationMs: null,
      bytes: null,
    });
    const first = frame("00000000-0000-7000-8000-0000000000f1", "upload", 1280, 720);
    const last = frame("00000000-0000-7000-8000-0000000000f2", "result", 1920, 1080);
    const details: GenerationDetails = {
      id: item(0).generationId,
      kind: "video",
      status: "completed",
      prompt: "волна накатывает на берег",
      modelId: "minimax-h3-fast",
      params: { kind: "video", mode: "frames", duration: 5, resolution: "480p", aspect: "9:16", sound: "on" },
      count: 2,
      priceTotal: 368,
      refunded: 0,
      createdAt: "2026-10-31T10:00:00.000Z",
      error: null,
      frames: { first, last },
      references: [],
      results: [],
      upscales: [],
    };
    vi.stubGlobal("fetch", respond(200, details));
    await repeatGeneration(new QueryClient(), details.id);
    expect(promptBar.get()).toMatchObject({
      mode: "video",
      prompt: "волна накатывает на берег",
      video: { modelId: "minimax-h3-fast", duration: 5, resolution: "480p", aspect: "9:16", count: 2, frames: { first, last } },
    });
  });
});

describe("«Повторить» у увеличенной", () => {
  const sourceGeneration = "00000000-0000-7000-8000-000000000555";
  const source = item(7, { generationId: sourceGeneration, width: 512, height: 512 });
  const upscaled = item(8, { width: 1024, height: 1024, modelId: "topaz-wonder-4", upscale: { factor: 2, upscalerId: "topaz-wonder-4", sourceResultId: source.id } });
  const base = { status: "completed" as const, kind: "image" as const, count: 1, priceTotal: 10, refunded: 0, createdAt: "2026-10-31T10:00:00.000Z", error: null, references: [], results: [], upscales: [] };
  const upscaleDetails = (src: FeedItem | null): GenerationDetails => ({
    ...base,
    id: upscaled.generationId,
    prompt: "яблоко",
    modelId: "topaz-wonder-4",
    params: { resolution: "2K", aspect: "1:1", width: 1024, height: 1024, upscale: { factor: 2 } },
    upscale: { factor: 2, upscalerId: "topaz-wonder-4", sourceResultId: src?.id ?? null, source: src },
  });
  const sourceDetails: GenerationDetails = {
    ...base,
    id: sourceGeneration,
    prompt: "исходный запрос",
    modelId: "nano-banana-pro",
    params: { resolution: "2K", aspect: "16:9", width: 2048, height: 1152 },
    count: 2,
  };
  const byUrl = (bodies: Record<string, unknown>) =>
    vi.fn(async (url: string) => new Response(JSON.stringify(bodies[url]), { status: bodies[url] ? 200 : 404, headers: { "content-type": "application/json" } }));

  it("кладёт в панель настройки исходной генерации и ничего не запускает", async () => {
    const fetch = byUrl({ [`/api/generations/${upscaled.generationId}`]: upscaleDetails(source), [`/api/generations/${sourceGeneration}`]: sourceDetails });
    vi.stubGlobal("fetch", fetch);
    await repeatWork(new QueryClient(), upscaled);
    expect(promptBar.get()).toMatchObject({ prompt: "исходный запрос", modelId: "nano-banana-pro", aspect: "16:9", count: 2 });
    for (const [, init] of fetch.mock.calls as unknown as [string, RequestInit | undefined][]) expect(init?.method ?? "GET").toBe("GET");
  });

  it("исходную удалили — понятная ошибка, панель не трогается", async () => {
    vi.stubGlobal("fetch", byUrl({ [`/api/generations/${upscaled.generationId}`]: upscaleDetails(null) }));
    await expect(repeatWork(new QueryClient(), upscaled)).rejects.toThrow("Исходная картинка удалена");
  });
});

describe("кадры из просмотра", () => {
  it("«Продолжить с последнего кадра» — последний кадр видео ставится первым", async () => {
    await continueFromLastFrame("video-id");
    expect(addResultAsFrame).toHaveBeenCalledExactlyOnceWith("video-id", "first", "video-last-frame");
  });

  it("у картинки «Как первый кадр» и «Как последний кадр»", async () => {
    await addAsFrame("image-id", "first");
    await addAsFrame("image-id", "last");
    expect(vi.mocked(addResultAsFrame).mock.calls).toEqual([
      ["image-id", "first", "image"],
      ["image-id", "last", "image"],
    ]);
  });

  it("ошибка кадра доходит до вызывающего: он покажет подсказку", async () => {
    vi.mocked(addResultAsFrame).mockRejectedValueOnce(new Error("Кадр ещё не готов"));
    await expect(continueFromLastFrame("video-id")).rejects.toThrow("Кадр ещё не готов");
  });
});

describe("neighborsFromCache", () => {
  const [a, pending, b, c] = [item(9), item(8, { status: "pending" }), item(7), item(6)];

  it("соседи по загруженной ленте, карточки «в работе» пропускаются", () => {
    const client = clientWith({ all: [{ items: [a, pending, b, c], nextCursor: null }] });
    expect(neighborsFromCache(client, "all", b.id)).toEqual({ prev: a, next: c });
    expect(neighborsFromCache(client, "all", a.id)).toEqual({ prev: null, next: b });
    expect(neighborsFromCache(client, "all", c.id)).toEqual({ prev: b, next: null });
  });

  it("на краю недогруженной ленты или вне её — не знает", () => {
    const client = clientWith({ all: [{ items: [a, b], nextCursor: b.id }] });
    expect(neighborsFromCache(client, "all", b.id)).toBeUndefined();
    expect(neighborsFromCache(client, "all", c.id)).toBeUndefined();
    expect(neighborsFromCache(client, "favorites", a.id)).toBeUndefined();
  });
});

describe("соседи после новой работы", () => {
  const [fresh, b, c] = [item(9), item(7), item(6)];

  it("новая готовая работа становится соседом «влево», даже если соседи уже были запомнены без неё", () => {
    const client = clientWith({ all: [{ items: [b, c], nextCursor: null }] });
    // b была самой новой: сервер ответил «слева никого».
    client.setQueryData(viewerKeys.neighbors("all", b.id), { prev: null, next: c });
    applyResult(client, fresh);
    expect(currentNeighbors(client, "all", b.id)).toEqual({ prev: fresh, next: c });
    expect(client.getQueryState(viewerKeys.neighbors("all", b.id))?.isInvalidated).toBe(true);
  });

  it("лента не знает соседей — берутся запомненные с сервера", () => {
    const client = clientWith({ all: [{ items: [b], nextCursor: b.id }] });
    client.setQueryData(viewerKeys.neighbors("all", b.id), { prev: fresh, next: c });
    expect(currentNeighbors(client, "all", b.id)).toEqual({ prev: fresh, next: c });
  });
});

describe("просмотр открыт, пока работа рисуется", () => {
  it("готовая работа заменяет запомненную карточку «в работе»: иначе просмотр показывает пустую рамку до перезагрузки", () => {
    const ready = item(5);
    const client = clientWith({ all: [{ items: [], nextCursor: null }] });
    client.setQueryData(viewerKeys.result(ready.id), { ...ready, status: "pending", thumbUrl: null, previewUrl: null });
    applyResult(client, ready);
    expect(client.getQueryData(viewerKeys.result(ready.id))).toEqual(ready);
  });

  it("ответ просмотра, отправленный до события «готово», не возвращает работу «в работу»", async () => {
    const ready = item(5);
    const pending = { ...ready, status: "pending" as const, thumbUrl: null, previewUrl: null };
    const client = clientWith({ all: [{ items: [pending], nextCursor: null }] });
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    client.setQueryData(viewerKeys.result(ready.id), pending);
    const reading = client.fetchQuery({ ...viewerResultQueryOptions(client, ready.id), staleTime: 0 });
    applyResult(client, ready);
    answer(new Response(JSON.stringify(pending), { status: 200, headers: { "content-type": "application/json" } }));
    await reading;
    expect(client.getQueryData(viewerKeys.result(ready.id))).toEqual(ready);
  });

  it("работу, которую не открывали, в кэш просмотра не кладём", () => {
    const client = clientWith({ all: [{ items: [], nextCursor: null }] });
    applyResult(client, item(5));
    expect(client.getQueryData(viewerKeys.result(item(5).id))).toBeUndefined();
  });
});
