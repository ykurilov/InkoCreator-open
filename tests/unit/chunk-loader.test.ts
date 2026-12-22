import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Кусок кода, который грузится отдельно (src/lib/chunkLoader.ts). Разовый сбой сети не запоминается навсегда:
// раздел, меню «+», поиск, микрофон, окно подтверждения можно загрузить снова — кнопкой «Повторить» или при новом открытии.
// Перерисовки сами по себе загрузку не повторяют.

vi.mock("@/lib/staleBuildReload", () => ({ noticeChunkFailure: vi.fn(), ignoreChunkFailure: vi.fn() }));

type Part = () => null;
const Part: Part = () => null;

async function loader(load: () => Promise<{ default: Part }>) {
  const { chunkLoader } = await import("@/lib/chunkLoader");
  return chunkLoader(load);
}

/** Прочитать кусок так, как это делает отрисовка: пока грузится — дождаться и прочитать снова. */
async function render(chunk: Awaited<ReturnType<typeof loader>>) {
  const first = chunk.read();
  if ("pending" in first) {
    await first.pending;
    return chunk.read();
  }
  return first;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("кусок кода", () => {
  it("загрузка заранее сообщает, когда кусок готов: отрисовка после неё не ждёт (без паузы Suspense)", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    await chunk.preload();
    expect(chunk.read()).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("загрузка заранее при сбое тоже завершается, без исключения", async () => {
    const chunk = await loader(async () => Promise.reject(new Error("network")));
    await expect(chunk.preload()).resolves.toBeUndefined();
    await expect(chunk.preload()).resolves.toBeUndefined();
  });

  it("загрузился — отдаётся сразу и больше не грузится", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    expect(await render(chunk)).toEqual({ component: Part });
    expect(chunk.read()).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("сбой — страница узнаёт о нём, а на месте куска подсказка", async () => {
    const failure = new Error("Failed to fetch dynamically imported module");
    const chunk = await loader(async () => Promise.reject(failure));
    expect(await render(chunk)).toEqual({ failed: true });
    const { noticeChunkFailure } = await import("@/lib/staleBuildReload");
    expect(noticeChunkFailure).toHaveBeenCalledWith(failure);
  });

  it("разовый сбой сети не запоминается: «Повторить» грузит снова и показывает кусок", async () => {
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValueOnce(new Error("network")).mockResolvedValue({ default: Part });
    const chunk = await loader(load);
    expect(await render(chunk)).toEqual({ failed: true });
    chunk.retry();
    expect(await render(chunk)).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("после сбоя обычные перерисовки не грузят снова (без мигания и запросов в офлайне); новое открытие — грузит", async () => {
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValueOnce(new Error("network")).mockResolvedValue({ default: Part });
    const chunk = await loader(load);
    expect(await render(chunk)).toEqual({ failed: true });
    vi.advanceTimersByTime(10 * 60_000);
    expect(chunk.read()).toEqual({ failed: true });
    expect(load).toHaveBeenCalledTimes(1);
    chunk.opened();
    expect(await render(chunk)).toEqual({ component: Part });
  });

  it("кусок переоткрывается сам сразу после сбоя (так делает React после ожидания) — это не новое открытие", async () => {
    const load = vi.fn(async (): Promise<{ default: Part }> => Promise.reject(new Error("network")));
    const chunk = await loader(load);
    expect(await render(chunk)).toEqual({ failed: true });
    chunk.opened();
    expect(chunk.read()).toEqual({ failed: true });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("пока кусок грузится, повторные отрисовки ждут ту же загрузку", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    const first = chunk.read();
    const second = chunk.read();
    expect("pending" in first && "pending" in second && first.pending === second.pending).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("загрузка заранее", () => {
  it("кусок, загруженный заранее, отдаётся при первой отрисовке сразу, без ожидания", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    expect(chunk.read()).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("отрисовка во время загрузки заранее ждёт ту же загрузку, а не начинает вторую", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    chunk.preload();
    expect(await render(chunk)).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("повторная подготовка не грузит заново", async () => {
    const load = vi.fn(async () => ({ default: Part }));
    const chunk = await loader(load);
    chunk.preload();
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    chunk.preload();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("сбой заранее тихий: страница не узнаёт о нём (и не обновляется из-за него), а при открытии кусок грузится снова", async () => {
    const failure = new Error("network");
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValueOnce(failure).mockResolvedValue({ default: Part });
    const chunk = await loader(load);
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    const { noticeChunkFailure, ignoreChunkFailure } = await import("@/lib/staleBuildReload");
    expect(noticeChunkFailure).not.toHaveBeenCalled();
    // Vite сообщает о сбое куска сам (vite:preloadError): эту ошибку страница не разбирает — человек кусок не ждал.
    expect(ignoreChunkFailure).toHaveBeenCalledWith(failure);
    expect(await render(chunk)).toEqual({ component: Part });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("если отрисовка уже ждала подготовку и та упала — это обычный сбой с подсказкой «Повторить»", async () => {
    const failure = new Error("network");
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValue(failure);
    const chunk = await loader(load);
    chunk.preload();
    expect(await render(chunk)).toEqual({ failed: true });
    const { noticeChunkFailure } = await import("@/lib/staleBuildReload");
    expect(noticeChunkFailure).toHaveBeenCalledWith(failure);
  });

  it("после обычного сбоя подготовка кусок не трогает: перегрузка только по «Повторить» или новому открытию", async () => {
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValue(new Error("network"));
    const chunk = await loader(load);
    expect(await render(chunk)).toEqual({ failed: true });
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(chunk.read()).toEqual({ failed: true });
  });

  it("после тихого сбоя заранее больше не грузит — ни при наведении на сто карточек, ни в простое: только явное открытие", async () => {
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValue(new Error("404"));
    const chunk = await loader(load);
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    for (let hover = 0; hover < 100; hover++) {
      chunk.preload();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(load).toHaveBeenCalledTimes(1);
    const { noticeChunkFailure } = await import("@/lib/staleBuildReload");
    expect(noticeChunkFailure).not.toHaveBeenCalled();
  });

  it("явное открытие после тихого сбоя грузит снова, показывает подсказку и сообщает странице о сбое", async () => {
    const failure = new Error("404");
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValue(failure);
    const chunk = await loader(load);
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    expect(await render(chunk)).toEqual({ failed: true });
    expect(load).toHaveBeenCalledTimes(2);
    const { noticeChunkFailure } = await import("@/lib/staleBuildReload");
    expect(noticeChunkFailure).toHaveBeenCalledWith(failure);
  });

  it("после тихого сбоя явное открытие удалось — кусок на месте, и подготовка его больше не трогает", async () => {
    const load = vi.fn<() => Promise<{ default: Part }>>().mockRejectedValueOnce(new Error("network")).mockResolvedValue({ default: Part });
    const chunk = await loader(load);
    chunk.preload();
    await vi.advanceTimersByTimeAsync(0);
    expect(await render(chunk)).toEqual({ component: Part });
    chunk.preload();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
