import { describe, expect, it } from "vitest";
import { createRateLimiter } from "@server/http/rate-limit";
import { createManualClock } from "../helpers/timers";

// Лимиты частоты запросов: скользящее окно, часы подменены.

describe("лимит частоты", () => {
  const rule = { limit: 3, windowMs: 60_000 };

  it("пускает до предела, дальше — отказ со временем до освобождения места", () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    expect(limiter.take("a", rule)).toEqual({ ok: true });
    clock.advance(10_000);
    expect(limiter.take("a", rule)).toEqual({ ok: true });
    expect(limiter.take("a", rule)).toEqual({ ok: true });
    expect(limiter.take("a", rule)).toEqual({ ok: false, retryAfterSeconds: 50 });
  });

  it("окно скользит: старый вызов уходит — место освобождается", () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    for (let i = 0; i < 3; i++) limiter.take("a", rule);
    clock.advance(59_999);
    expect(limiter.take("a", rule).ok).toBe(false);
    clock.advance(1);
    expect(limiter.take("a", rule)).toEqual({ ok: true });
  });

  it("отказы не занимают место", () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    for (let i = 0; i < 10; i++) limiter.take("a", rule);
    clock.advance(60_000);
    expect(limiter.take("a", rule)).toEqual({ ok: true });
  });

  it("ключи независимы", () => {
    const limiter = createRateLimiter(createManualClock());
    for (let i = 0; i < 3; i++) limiter.take("a", rule);
    expect(limiter.take("b", rule)).toEqual({ ok: true });
  });

  it("уборка ключей по минутному окну не стирает часовые окна других ключей", () => {
    const clock = createManualClock();
    const limiter = createRateLimiter(clock);
    const hourly = { limit: 2, windowMs: 3_600_000 };
    limiter.take("register", hourly);
    limiter.take("register", hourly);
    clock.advance(120_000);
    for (let i = 0; i < 1500; i++) limiter.take(`minute:${i}`, rule);
    expect(limiter.take("register", hourly).ok).toBe(false);
  });

  it("много живых ключей — вызов не обходит их все каждый раз", () => {
    // Считаем шаги обхода записей, а не время: медленная машина не красит тест, квадратичный обход — красит.
    let visited = 0;
    class CountedMap<K, V> extends Map<K, V> {
      override *[Symbol.iterator](): MapIterator<[K, V]> {
        for (const entry of super[Symbol.iterator]()) {
          visited++;
          yield entry;
        }
      }
    }
    const limiter = createRateLimiter(createManualClock(), new CountedMap());
    const keys = 40_000;
    for (let i = 0; i < keys; i++) limiter.take(`address:${i}`, rule);
    expect(visited).toBeLessThan(3 * keys);
  });
});
