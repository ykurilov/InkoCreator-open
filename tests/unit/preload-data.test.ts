import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { FeedItem } from "@shared/api/feed";
import { viewerKeys } from "@/features/viewer/queries";

// Данные, которые берутся заранее через общий QueryClient: подробности работы (при наведении на карточку) и данные раздела
// (при наведении на пункт меню и при переходе — параллельно с загрузкой кода).

// Запросы заранее идут через quietApi (тихо сдаётся при 401); обычный api при предзапросе не вызывается.
const api = vi.fn();
const quiet = vi.fn();
vi.mock("@/lib/api", () => ({ api: (...args: unknown[]) => api(...args), quietApi: (...args: unknown[]) => quiet(...args), ApiRequestError: class extends Error {} }));

const work = (patch: Partial<FeedItem> = {}) =>
  ({ id: "r1", generationId: "g1", status: "ready", kind: "image", prompt: "кот", ...patch }) as unknown as FeedItem;

beforeEach(() => {
  vi.resetModules();
  api.mockReset();
  quiet.mockReset();
});

describe("подробности работы заранее", () => {
  it("готовая работа: подробности ложатся в кэш просмотра, повторное наведение их не просит снова", async () => {
    quiet.mockResolvedValue({ id: "g1" });
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    await prefetchWorkDetails(client, work()).done;
    expect(quiet).toHaveBeenCalledTimes(1);
    expect(quiet).toHaveBeenCalledWith("/api/generations/g1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(client.getQueryData(viewerKeys.generation("g1"))).toEqual({ id: "g1" });
    await prefetchWorkDetails(client, work()).done;
    expect(quiet).toHaveBeenCalledTimes(1);
  });

  it("работа ещё в процессе: подробностей нет, запроса нет", async () => {
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    await prefetchWorkDetails(client, work({ status: "pending" })).done;
    expect(quiet).not.toHaveBeenCalled();
  });

  it("сбой запроса заранее тихий; просмотр потом спросит сам", async () => {
    quiet.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: "g1" });
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    await expect(prefetchWorkDetails(client, work()).done).resolves.toBeUndefined();
    await prefetchWorkDetails(client, work()).done;
    expect(client.getQueryData(viewerKeys.generation("g1"))).toEqual({ id: "g1" });
  });

  it("просмотр по адресу работы из ленты: подробности берутся по карточке из кэша ленты", async () => {
    quiet.mockResolvedValue({ id: "g1" });
    const client = new QueryClient();
    client.setQueryData(viewerKeys.result("r1"), work());
    const { prefetchOpenedWork } = await import("@/features/viewer/prefetch");
    await prefetchOpenedWork(client, "r1");
    expect(quiet).toHaveBeenCalledWith("/api/generations/g1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("просмотр по прямой ссылке, работы в кэше нет: ничего не придумываем, спросит сам просмотр", async () => {
    const client = new QueryClient();
    const { prefetchOpenedWork } = await import("@/features/viewer/prefetch");
    await prefetchOpenedWork(client, "unknown");
    expect(quiet).not.toHaveBeenCalled();
  });
});

describe("ограничения предзапросов подробностей", () => {
  const manyWorks = (count: number) => Array.from({ length: count }, (_, i) => work({ id: `r${i}`, generationId: `g${i}` }));

  it("не больше двух запросов одновременно: остальные не уходят, а когда места освободились — снова можно", async () => {
    const releases: Array<() => void> = [];
    quiet.mockImplementation(() => new Promise((resolve) => releases.push(() => resolve({ id: "x" }))));
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    const started = manyWorks(6).map((item) => prefetchWorkDetails(client, item));
    expect(quiet).toHaveBeenCalledTimes(2);
    releases.forEach((release) => release());
    await Promise.all(started.map((item) => item.done));
    quiet.mockResolvedValue({ id: "x" });
    await prefetchWorkDetails(client, work({ id: "late", generationId: "g-late" })).done;
    expect(quiet).toHaveBeenCalledTimes(3);
  });

  it("мышь ушла, пока запрос идёт, — запрос отменяется (сигнал срабатывает), в кэше ничего не остаётся", async () => {
    let signal: AbortSignal | undefined;
    quiet.mockImplementation(
      (_path: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal = init.signal;
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        }),
    );
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    const started = prefetchWorkDetails(client, work());
    expect(signal?.aborted).toBe(false);
    started.cancel();
    await started.done;
    expect(signal?.aborted).toBe(true);
    expect(client.getQueryData(viewerKeys.generation("g1"))).toBeUndefined();
  });

  it("за этими данными уже следит открытый просмотр — отмена их не трогает", async () => {
    let signal: AbortSignal | undefined;
    quiet.mockImplementation((_path: string, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Promise((resolve) => setTimeout(() => resolve({ id: "g1" }), 20));
    });
    const client = new QueryClient();
    const { QueryObserver } = await import("@tanstack/react-query");
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    const started = prefetchWorkDetails(client, work());
    const observer = new QueryObserver(client, { queryKey: viewerKeys.generation("g1"), queryFn: () => Promise.resolve({ id: "g1" }), staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    started.cancel();
    await started.done;
    expect(signal?.aborted).toBe(false);
    unsubscribe();
  });

  it("401 при предзапросе — молча: ошибки наружу нет, повторов нет, просмотр спросит сам", async () => {
    quiet.mockRejectedValue(Object.assign(new Error("Нужно войти"), { status: 401 }));
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    await expect(prefetchWorkDetails(client, work()).done).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalledTimes(1);
    expect(api).not.toHaveBeenCalled();
  });

  it("за данными уже идёт чужой запрос — второго не отправляем", async () => {
    quiet.mockImplementation(() => new Promise(() => {}));
    const client = new QueryClient();
    const { prefetchWorkDetails } = await import("@/features/viewer/prefetch");
    prefetchWorkDetails(client, work());
    prefetchWorkDetails(client, work());
    expect(quiet).toHaveBeenCalledTimes(1);
  });
});

describe("данные раздела заранее", () => {
  it("открытая работа, которой нет в ленте, и разделы без своих данных ничего не просят", async () => {
    const client = new QueryClient();
    const { prefetchSectionData } = await import("@/app/section-preload");
    for (const path of ["/", "/settings", "/r/abc", "/nowhere"]) await prefetchSectionData(client, path);
    expect(quiet).not.toHaveBeenCalled();
  });
});
