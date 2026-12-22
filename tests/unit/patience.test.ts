import { describe, expect, it } from "vitest";
import { PATIENCE_BUDGET_MS, TransientFetchError, withPatience } from "@server/providers/patience";

// Повторы с нарастающей паузой: хранилище поставщика первые секунды отвечает 503 на свежую ссылку.

/** Подменённые часы: пауза двигает время, не ожидая. */
function fakeClock() {
  let now = 0;
  const pauses: number[] = [];
  return {
    pauses,
    now: () => now,
    sleep: async (ms: number) => {
      pauses.push(ms);
      now += ms;
    },
  };
}

describe("withPatience", () => {
  it("удалось сразу — без пауз", async () => {
    const clock = fakeClock();
    await expect(withPatience(async () => 7, clock)).resolves.toBe(7);
    expect(clock.pauses).toEqual([]);
  });

  it("временный сбой — повтор с нарастающей паузой, первая короткая", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await withPatience(async () => {
      if (++calls < 4) throw new TransientFetchError("HTTP 503");
      return "ok";
    }, clock);
    expect(result).toBe("ok");
    expect(clock.pauses).toEqual([500, 1000, 2000]);
  });

  it("постоянная ошибка — без повтора", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(
      withPatience(async () => {
        calls++;
        throw new Error("не картинка");
      }, clock),
    ).rejects.toThrow("не картинка");
    expect(calls).toBe(1);
    expect(clock.pauses).toEqual([]);
  });

  it("сбой не проходит — сдаётся через минуту с последней ошибкой, паузы не длиннее 2 с", async () => {
    const clock = fakeClock();
    let calls = 0;
    const error = await withPatience(async () => {
      calls++;
      throw new TransientFetchError(`HTTP 503 #${calls}`);
    }, clock).catch((e: Error) => e);
    expect(error.message).toBe(`HTTP 503 #${calls}`);
    expect(clock.now()).toBe(PATIENCE_BUDGET_MS);
    expect(PATIENCE_BUDGET_MS).toBe(60_000);
    expect(Math.max(...clock.pauses)).toBeLessThanOrEqual(2000);
    expect(calls).toBe(clock.pauses.length + 1);
  });

  it("свой предел паузы и ожидания", async () => {
    const clock = fakeClock();
    await expect(
      withPatience(
        async () => {
          throw new TransientFetchError("HTTP 503");
        },
        { ...clock, budgetMs: 5000, maxPauseMs: 1000 },
      ),
    ).rejects.toThrow("HTTP 503");
    expect(clock.pauses).toEqual([500, 1000, 1000, 1000, 1000, 500]);
  });
});
