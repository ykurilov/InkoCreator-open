import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import { publicCatalog } from "@shared/catalog";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";

// Запуск из панели: карточка «Отправляем» сразу после локальной проверки, подтверждение и списание — только по ответу сервера.

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

const catalog = publicCatalog(1);
const studio = { ...catalog, video: { priceVersion: videoPriceVersion(catalog.markup, videoCatalog), models: videoCatalog } };

const result = (n: number): FeedItem => ({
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
  modelId: "x",
  prompt: "кот",
  failure: null,
  createdAt: "2026-12-20T10:00:00.000Z",
});
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const accepted = (items: FeedItem[]) => () => json(201, { generation: { id: "g" }, results: items, balance: 1 });

type Answer = () => Response | Error;

async function setup() {
  vi.resetModules();
  const bodies: string[] = [];
  const pending: Array<(answer: Answer) => void> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Promise<Response>((resolve, reject) =>
        pending.push((answer) => {
          const value = answer();
          if (value instanceof Error) reject(value);
          else resolve(value);
        }),
      );
    }),
  );
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  const { promptBar } = await import("@/features/prompt-bar/store");
  const { launchGeneration } = await import("@/features/prompt-bar/launch");
  const sending = await import("@/features/feed/sending");
  const cache = await import("@/features/feed/cache");
  const { queryKeys } = await import("@/lib/bootstrap");
  promptBar.setUser("anna");
  promptBar.setCatalog(studio);
  promptBar.setPrompt("кот на подоконнике");
  const client = new QueryClient();
  for (const tab of cache.FEED_TABS) client.setQueryData(cache.feedKeys.tab(tab), { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
  client.setQueryData(queryKeys.balance, 500);
  const temps = () => sending.mergeSending("all", [], sending.sendingState()).items;
  const feed = () => cache.feedItems(client.getQueryData(cache.feedKeys.tab("all")));
  /** Ответить на следующий запрос, когда он уйдёт. */
  const answer = async (value: Answer) => {
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
    pending.shift()!(value);
  };
  return { client, promptBar, bodies, temps, feed, answer, queryKeys, sending, cache, launch: () => launchGeneration(client, promptBar.get(), studio) };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("карточка «Отправляем» при запуске из панели", () => {
  it("появляется сразу, до ответа сервера, по числу вариантов; баланс не трогает", async () => {
    const { promptBar, temps, launch, answer, client, queryKeys, feed } = await setup();
    const count = promptBar.get().count;
    const running = launch();
    expect(temps()).toHaveLength(count);
    expect(client.getQueryData(queryKeys.balance)).toBe(500);
    await answer(accepted([result(11), result(10)]));
    expect(await running).toEqual({ ok: true });
    expect(temps()).toHaveLength(0);
    expect(feed().map((i) => i.id)).toEqual([result(11).id, result(10).id]);
    expect(client.getQueryData(queryKeys.balance)).toBe(500);
  });

  it.each([
    ["нет кредитов", () => json(402, { error: "insufficient_credits", message: "Не хватает" }), "Не хватает кредитов на эту генерацию"],
    ["лимит одновременных", () => json(429, { error: "active_limit", message: "Сейчас уже идут 4 работы — дождитесь одной" }), "Сейчас уже идут 4 работы — дождитесь одной"],
    ["ошибка сервера", () => json(500, { error: "internal", message: "Сбой" }), "Сбой"],
  ])("отказ (%s): карточка исчезает, причина та же, черновик на месте", async (_name, failure, message) => {
    const { promptBar, temps, launch, answer, feed } = await setup();
    const before = promptBar.get();
    const running = launch();
    expect(temps().length).toBeGreaterThan(0);
    await answer(failure);
    expect(await running).toMatchObject({ ok: false, message });
    expect(temps()).toHaveLength(0);
    expect(feed()).toHaveLength(0);
    expect(promptBar.get().prompt).toBe(before.prompt);
    expect(promptBar.get().references).toEqual(before.references);
  });

  it("обрыв связи: карточка держится, повтор с тем же ключом, после ответа — настоящие карточки", async () => {
    const { temps, launch, answer, bodies, feed } = await setup();
    const running = launch();
    await answer(() => new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(600);
    expect(temps().length).toBeGreaterThan(0);
    await answer(accepted([result(11), result(10)]));
    expect(await running).toEqual({ ok: true });
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[1]!).clientId).toBe(JSON.parse(bodies[0]!).clientId);
    expect(temps()).toHaveLength(0);
    expect(feed()).toHaveLength(2);
  });

  it("то же нажатие ещё раз, пока запуск в пути, вторых временных карточек не ставит", async () => {
    const { promptBar, temps, launch, answer } = await setup();
    const first = launch();
    const second = launch();
    expect(temps()).toHaveLength(promptBar.get().count);
    await answer(accepted([result(11), result(10)]));
    await Promise.all([first, second]);
    expect(temps()).toHaveLength(0);
  });

  it("ответ сервера: ни в одном кадре место карточки не пустеет — лента уже с настоящими, когда временные уходят", async () => {
    const { promptBar, launch, answer, client, sending, cache } = await setup();
    const count = promptBar.get().count;
    const observer = new QueryObserver(client, { queryKey: cache.feedKeys.tab("all"), enabled: false });
    const frames: number[] = [];
    // Как React: на каждое уведомление читает текущее состояние ленты и временных карточек.
    const frame = () => frames.push(sending.mergeSending("all", cache.feedItems(observer.getCurrentResult().data as never), sending.sendingState()).items.length);
    const stopFeed = observer.subscribe(frame);
    const stopSending = sending.subscribeSending(frame);
    const running = launch();
    await answer(accepted([result(11), result(10)].slice(0, count)));
    await running;
    await vi.advanceTimersByTimeAsync(10);
    stopFeed();
    stopSending();
    expect(frames.length).toBeGreaterThan(1);
    expect(Math.min(...frames)).toBe(count);
  });

  it("локальная проверка не прошла — карточки нет и запроса нет", async () => {
    const { promptBar, temps, bodies, client } = await setup();
    const { launchGeneration } = await import("@/features/prompt-bar/launch");
    const broken = { ...promptBar.get(), prompt: "смотри @Image_9" };
    const outcome = await launchGeneration(client, broken, studio);
    expect(outcome.ok).toBe(false);
    expect(temps()).toHaveLength(0);
    expect(bodies).toHaveLength(0);
  });
});
