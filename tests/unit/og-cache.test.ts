import { describe, expect, it } from "vitest";
import { createOgCache } from "@server/shares/og-cache";

// Готовые og.jpg публикаций (specs/024-share-publish): считаются один раз, предел памяти соблюдается.

const image = (size: number, fill = 1) => Buffer.alloc(size, fill);

describe("кэш og.jpg", () => {
  it("картинка считается один раз; одновременные запросы ждут один расчёт", async () => {
    const cache = createOgCache(1000);
    let made = 0;
    const make = async () => (made++, image(100));
    const [a, b] = await Promise.all([cache.get("t:k", make), cache.get("t:k", make)]);
    await cache.get("t:k", make);
    expect(made).toBe(1);
    expect(a.equals(b)).toBe(true);
  });

  it("сверх предела вытесняются давно не нужные, свежие остаются", async () => {
    const cache = createOgCache(250);
    const counts = new Map<string, number>();
    const make = (key: string) => async () => (counts.set(key, (counts.get(key) ?? 0) + 1), image(100));
    await cache.get("a", make("a"));
    await cache.get("b", make("b"));
    await cache.get("a", make("a")); // «a» снова нужна — свежее «b»
    await cache.get("c", make("c")); // 300 байт > 250: уходит «b»
    await cache.get("a", make("a"));
    await cache.get("b", make("b"));
    expect(counts.get("a")).toBe(1);
    expect(counts.get("b")).toBe(2);
  });

  it("сбой расчёта не запоминается: следующий запрос пробует снова", async () => {
    const cache = createOgCache(1000);
    await expect(cache.get("x", () => Promise.reject(new Error("нет файла")))).rejects.toThrow("нет файла");
    expect((await cache.get("x", async () => image(10, 7)))[0]).toBe(7);
  });

  it("картинка больше предела отдаётся, но не хранится", async () => {
    const cache = createOgCache(50);
    let made = 0;
    await cache.get("big", async () => (made++, image(100)));
    await cache.get("big", async () => (made++, image(100)));
    expect(made).toBe(2);
  });
});
