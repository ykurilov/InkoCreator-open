import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMask, hasWaitingAreas, shapeOf } from "@/features/viewer/editor/masks/mask-draft";
import { AREA_MASK_TIMEOUT_MS, createAreaMaskController, replaceAreaMaskController, type AreaState } from "@/features/viewer/editor/masks/useAreaMasks";
import type { MaskArea } from "@shared/api/image-masks";

// POST /api/image-masks не должен зависать навсегда в loading при обрыве или зависании сети:
// таймаут отменяет запрос через AbortController, переводит область в error с retry=true
// и разблокирует кнопку «Сохранить» (hasWaitingAreas → false).

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const READY_MASK = {
  id: "00000000-0000-4000-8000-0000000000b1",
  area: "sky" as const,
  status: "ready" as const,
  url: "/files/masks/sky.png",
};

function hangingFetch(rejectWithAbortError = false) {
  const signals: AbortSignal[] = [];
  const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    if (signal) signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => reject(rejectWithAbortError ? new DOMException("The operation was aborted.", "AbortError") : signal.reason),
        { once: true },
      );
    });
  });
  return { fetchMock, signals };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useAreaMasks: таймаут и отмена POST /api/image-masks", () => {
  it("зависший запрос отменяется по таймауту, переходит в error с retry=true и разблокирует hasWaitingAreas", async () => {
    const { fetchMock, signals } = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    let states!: Record<MaskArea, AreaState>;
    const ctl = createAreaMaskController("source-1", (next) => { states = next; });
    states = ctl.getStates();
    const { recipe } = addMask({ v: 2 }, shapeOf("sky"))!;

    ctl.request("sky");
    expect(states.sky).toEqual({ status: "loading" });
    expect(hasWaitingAreas(recipe, states)).toBe(true);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(AREA_MASK_TIMEOUT_MS);

    expect(signals[0]!.aborted).toBe(true);
    expect(states.sky.status).toBe("error");
    if (states.sky.status === "error") {
      expect(states.sky.retry).toBe(true);
      expect(states.sky.text).not.toMatch(/aborted/i);
    }
    expect(hasWaitingAreas(recipe, states)).toBe(false);
  });

  it("даже если fetch при abort отклоняет стандартным DOMException AbortError, ошибка остаётся понятной и повторяемой", async () => {
    const { fetchMock } = hangingFetch(true);
    vi.stubGlobal("fetch", fetchMock);

    let states!: Record<MaskArea, AreaState>;
    const ctl = createAreaMaskController("source-1", (next) => { states = next; });
    states = ctl.getStates();

    ctl.request("sky");
    await vi.advanceTimersByTimeAsync(AREA_MASK_TIMEOUT_MS);

    expect(states.sky.status).toBe("error");
    if (states.sky.status === "error") {
      expect(states.sky.retry).toBe(true);
      expect(states.sky.text).not.toMatch(/aborted/i);
    }
  });

  it("после таймаута запрос можно повторить, и успешный ответ переводит область в ready", async () => {
    const { fetchMock } = hangingFetch();
    fetchMock.mockImplementationOnce((_input: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    fetchMock.mockResolvedValueOnce(json(200, { mask: READY_MASK }));
    vi.stubGlobal("fetch", fetchMock);

    let states!: Record<MaskArea, AreaState>;
    const ctl = createAreaMaskController("source-1", (next) => { states = next; });
    states = ctl.getStates();

    ctl.request("sky");
    await vi.advanceTimersByTimeAsync(AREA_MASK_TIMEOUT_MS);
    expect(states.sky.status).toBe("error");

    ctl.request("sky");
    expect(states.sky).toEqual({ status: "loading" });
    await vi.advanceTimersByTimeAsync(1);

    expect(states.sky).toEqual({ status: "ready", mask: READY_MASK });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("при размонтировании (dispose) активный запрос отменяется, таймер очищается и onChange больше не вызывается", async () => {
    const { fetchMock, signals } = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const onChange = vi.fn();
    const ctl = createAreaMaskController("source-1", onChange);

    ctl.request("sky");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(signals[0]!.aborted).toBe(false);

    ctl.dispose();
    expect(signals[0]!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(AREA_MASK_TIMEOUT_MS);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("успешный ответ до таймаута очищает таймер и не вызывает abort после завершения", async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve(json(200, { mask: READY_MASK }));
    });
    vi.stubGlobal("fetch", fetchMock);

    let states!: Record<MaskArea, AreaState>;
    const ctl = createAreaMaskController("source-1", (next) => { states = next; });
    states = ctl.getStates();

    ctl.request("sky");
    await vi.advanceTimersByTimeAsync(1);

    expect(states.sky).toEqual({ status: "ready", mask: READY_MASK });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(AREA_MASK_TIMEOUT_MS);
    expect(signals[0]!.aborted).toBe(false);
    expect(states.sky).toEqual({ status: "ready", mask: READY_MASK });
  });

  it("повторная активация после dispose (StrictMode) не затирается отменённым первым запросом", async () => {
    let rejectFirst!: (reason: unknown) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        rejectFirst = reject;
        init?.signal?.addEventListener("abort", () => {}, { once: true });
      }))
      .mockResolvedValueOnce(json(200, { mask: READY_MASK }));
    vi.stubGlobal("fetch", fetchMock);

    let states!: Record<MaskArea, AreaState>;
    const ctl = createAreaMaskController("source-1", (next) => { states = next; });
    states = ctl.getStates();

    ctl.request("sky");
    ctl.dispose();
    ctl.activate();
    ctl.request("sky");

    // Отменённый первый запрос завершается позже второго запуска
    rejectFirst(new DOMException("The operation was aborted.", "AbortError"));
    await vi.advanceTimersByTimeAsync(1);

    expect(states.sky).toEqual({ status: "ready", mask: READY_MASK });
  });

  it("клиентский таймаут превышает серверное ожидание 90с", () => {
    expect(AREA_MASK_TIMEOUT_MS).toBeGreaterThan(90_000);
  });

  it("повторный запуск (again=true) и смена item.id немедленно отменяют предыдущий AbortController и чистят его таймер", async () => {
    const { fetchMock, signals } = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const ctl1 = createAreaMaskController("source-1", () => {});
    ctl1.request("sky");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    // Повторный запуск по той же области немедленно отменяет предыдущий контроллер и его таймер
    ctl1.request("sky", true);
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    // Смена item.id немедленно отменяет все активные запросы старого контроллера
    const ctl2 = replaceAreaMaskController(ctl1, "source-2", () => {});
    expect(signals[1]!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    ctl2.request("sky");
    expect(signals).toHaveLength(3);
    expect(signals[2]!.aborted).toBe(false);
    ctl2.dispose();
  });
});
