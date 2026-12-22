import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedItem, ImageFeedItem } from "@shared/api/feed";
import { FEED_TABS, feedKeys, prependPending, type FeedCache } from "@/features/feed/cache";

// Временная карточка «Отправляем»: видна сразу после нажатия, пока сервер не ответил. Настоящая карточка узнаётся по
// clientId запуска (ответ сервера или событие ленты с этим clientId) и занимает место временной с её ключом в сетке:
// ни дублей, ни мигания. Чужие работы — другой вкладки, устройства, другого запуска — места не занимают.

const GEN_A = "00000000-0000-7000-8000-00000000a000";
const GEN_B = "00000000-0000-7000-8000-00000000b000";
const CLIENT_A = "aaaaaaaa-0000-4000-8000-000000000000";
const CLIENT_B = "bbbbbbbb-0000-4000-8000-000000000000";

const item = (n: number, patch: Partial<ImageFeedItem> = {}): FeedItem => ({
  id: `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  generationId: GEN_A,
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

function clientWith(items: FeedItem[]): QueryClient {
  const client = new QueryClient();
  for (const tab of FEED_TABS) client.setQueryData<FeedCache>(feedKeys.tab(tab), { pages: [{ items, nextCursor: null }], pageParams: [null] });
  return client;
}
const allOf = (client: QueryClient) => client.getQueryData<FeedCache>(feedKeys.tab("all"))!.pages.flatMap((page) => page.items);

const draft = { kind: "image" as const, modelId: "gpt-image-2.5-flare", count: 2, aspect: "16:9" };

let sending: typeof import("@/features/feed/sending");
beforeEach(async () => {
  vi.resetModules();
  sending = await import("@/features/feed/sending");
});

const view = (tab: Parameters<typeof sending.mergeSending>[0], items: FeedItem[]) => sending.mergeSending(tab, items, sending.sendingState());
const shown = (client: QueryClient) => {
  const merged = view("all", allOf(client));
  return merged.items.map((i) => ({ key: merged.keyOf(i.id), sending: sending.isSendingItem(i) }));
};
/** Событие ленты: сначала связь с запуском, потом карточка в кэш — как в lib/events.ts. */
const event = (client: QueryClient, clientId: string | null, ...items: FeedItem[]) => {
  for (const one of items) {
    if (clientId) sending.noteLaunchItem(clientId, one);
    prependPending(client, [one]);
  }
};

describe("временные карточки запуска", () => {
  it("сразу встают первыми во «Все» и во вкладку своего вида, в другие — нет", () => {
    const old = item(1, { status: "ready", generationId: GEN_B });
    const client = clientWith([old]);
    sending.startSending(client, draft, CLIENT_A);
    const all = view("all", [old]);
    expect(all.items).toHaveLength(3);
    expect(all.items.slice(0, 2).every(sending.isSendingItem)).toBe(true);
    expect(all.items[0]!.status).toBe("pending");
    expect(all.items[0]!.width / all.items[0]!.height).toBeCloseTo(16 / 9);
    expect(all.items[2]).toBe(old);
    expect(view("images", [old]).items).toHaveLength(3);
    expect(view("videos", []).items).toHaveLength(0);
    expect(view("favorites", []).items).toHaveLength(0);
  });

  it("«Авто» — карточка квадратная, как у сервера", () => {
    sending.startSending(clientWith([]), { ...draft, aspect: "auto" }, CLIENT_A);
    const [first] = view("all", []).items;
    expect(first!.width).toBe(first!.height);
  });

  it("ответ сервера: временных нет, настоящие встают на их места с теми же ключами", () => {
    const client = clientWith([]);
    const handle = sending.startSending(client, draft, CLIENT_A);
    const tempKeys = shown(client).map((c) => c.key);
    const real = [item(10), item(11)];
    prependPending(client, real);
    handle.settle(real);
    expect(shown(client)).toEqual(tempKeys.map((key) => ({ key, sending: false })));
  });

  it("событие ленты с clientId запуска пришло раньше ответа: дубля нет, ключ временной; ответ ничего не меняет", () => {
    const old = item(1, { status: "ready", generationId: GEN_B });
    const client = clientWith([old]);
    const handle = sending.startSending(client, draft, CLIENT_A);
    const tempKeys = shown(client).slice(0, 2).map((c) => c.key);
    event(client, CLIENT_A, item(10), item(11));
    const early = shown(client);
    expect(early).toEqual([...tempKeys.map((key) => ({ key, sending: false })), { key: old.id, sending: false }]);
    prependPending(client, [item(10), item(11)]);
    handle.settle([item(10), item(11)]);
    expect(shown(client)).toEqual(early);
  });

  it("событие уже готовой работы (быстрая модель) тоже занимает место временной", () => {
    const client = clientWith([]);
    sending.startSending(client, { ...draft, count: 1 }, CLIENT_A);
    event(client, CLIENT_A, item(10, { status: "ready" }));
    expect(shown(client)).toEqual([{ key: expect.stringMatching(/^sending:/), sending: false }]);
  });

  it("работа той же модели из другой вкладки или устройства места не занимает и потом не прыгает", () => {
    const client = clientWith([]);
    const handle = sending.startSending(client, draft, CLIENT_A);
    const tempKeys = shown(client).map((c) => c.key);
    // Событие без clientId этой вкладки (другое устройство) и с чужим clientId (другая вкладка).
    const foreign = item(20, { generationId: GEN_B });
    const otherTab = item(21, { generationId: "00000000-0000-7000-8000-00000000c000" });
    event(client, null, foreign);
    event(client, CLIENT_B, otherTab);
    expect(shown(client)).toEqual([
      ...tempKeys.map((key) => ({ key, sending: true })),
      { key: otherTab.id, sending: false },
      { key: foreign.id, sending: false },
    ]);
    const real = [item(30), item(31)];
    prependPending(client, real);
    handle.settle(real);
    const after = view("all", allOf(client));
    expect(after.keyOf(foreign.id)).toBe(foreign.id);
    expect(after.keyOf(otherTab.id)).toBe(otherTab.id);
    expect(real.map((r) => after.keyOf(r.id)).sort()).toEqual([...tempKeys].sort());
  });

  it("два запуска одной модели одновременно: событие второго не занимает места первого", () => {
    const client = clientWith([]);
    const first = sending.startSending(client, { ...draft, count: 1 }, CLIENT_A);
    const second = sending.startSending(client, { ...draft, count: 1 }, CLIENT_B);
    const [secondKey, firstKey] = shown(client).map((c) => c.key);
    event(client, CLIENT_B, item(40, { generationId: GEN_B }));
    expect(shown(client)).toEqual([
      { key: firstKey, sending: true },
      { key: secondKey, sending: false },
    ]);
    prependPending(client, [item(41)]);
    first.settle([item(41)]);
    second.settle([item(40, { generationId: GEN_B })]);
    const after = view("all", allOf(client));
    expect(after.keyOf(item(41).id)).toBe(firstKey);
    expect(after.keyOf(item(40).id)).toBe(secondKey);
  });

  it("повтор неясного запуска с тем же clientId, карточка уже пришла событием: второй «Отправляем» нет, ключ не меняется", () => {
    const client = clientWith([]);
    const lost = sending.startSending(client, { ...draft, count: 1 }, CLIENT_A);
    event(client, CLIENT_A, item(10));
    lost.settle(null);
    const before = shown(client);
    expect(before).toEqual([{ key: expect.stringMatching(/^sending:/), sending: false }]);
    const retry = sending.startSending(client, { ...draft, count: 1 }, CLIENT_A);
    expect(shown(client)).toEqual(before);
    prependPending(client, [item(10)]);
    retry.settle([item(10)]);
    expect(shown(client)).toEqual(before);
  });

  it("повтор неясного запуска, событие пришло уже после отказа: второй «Отправляем» нет, ключ не меняется", () => {
    const client = clientWith([]);
    sending.startSending(client, { ...draft, count: 1 }, CLIENT_A).settle(null);
    event(client, CLIENT_A, item(10));
    const before = shown(client);
    expect(before).toEqual([{ key: item(10).id, sending: false }]);
    const retry = sending.startSending(client, { ...draft, count: 1 }, CLIENT_A);
    expect(shown(client)).toEqual(before);
    prependPending(client, [item(10)]);
    retry.settle([item(10)]);
    expect(shown(client)).toEqual(before);
  });

  it("отказ сервера: временные карточки исчезают", () => {
    const client = clientWith([]);
    const handle = sending.startSending(client, draft, CLIENT_A);
    handle.settle(null);
    expect(view("all", []).items).toHaveLength(0);
  });

  it("подписчики узнают о появлении и уходе временных карточек", () => {
    const listener = vi.fn();
    const unsubscribe = sending.subscribeSending(listener);
    const handle = sending.startSending(clientWith([]), draft, CLIENT_A);
    expect(listener).toHaveBeenCalledTimes(1);
    handle.settle(null);
    handle.settle(null);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
