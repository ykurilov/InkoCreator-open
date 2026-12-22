import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowIdlePreload, allowIntentPreload, waitForFirstScreenImages } from "@/lib/preload-policy";

// Когда готовить заранее. Экономия трафика и самая медленная сеть (2g, slow-2g): в простое ничего не грузим; 3g — грузим (задержка 280 мс); по наведению и касанию —
// только без экономии трафика. Остальным простой начинается после картинок первого экрана, а не по одному простою процессора.

describe("сеть", () => {
  it("обычная быстрая сеть и неизвестная (нет данных у браузера) — можно", () => {
    expect(allowIdlePreload({ effectiveType: "4g", saveData: false })).toBe(true);
    expect(allowIdlePreload(undefined)).toBe(true);
    expect(allowIntentPreload(undefined)).toBe(true);
  });

  it("экономия трафика — нельзя ни в простое, ни по наведению", () => {
    expect(allowIdlePreload({ effectiveType: "4g", saveData: true })).toBe(false);
    expect(allowIntentPreload({ effectiveType: "4g", saveData: true })).toBe(false);
  });

  it("3g (задержка около 280 мс: медленная мобильная сеть) — можно и в простое, и по наведению", () => {
    expect(allowIdlePreload({ effectiveType: "3g", saveData: false })).toBe(true);
    expect(allowIntentPreload({ effectiveType: "3g" })).toBe(true);
  });

  it.each(["slow-2g", "2g"])("самая медленная сеть %s — в простое нельзя, по наведению можно: человек уже тянется к работе", (effectiveType) => {
    expect(allowIdlePreload({ effectiveType })).toBe(false);
    expect(allowIntentPreload({ effectiveType })).toBe(true);
  });
});

describe("картинки первого экрана", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const image = (complete: boolean) => ({ complete });

  it("картинки ещё грузятся — ждём; догрузились — готово", async () => {
    const images = [image(false), image(true)];
    let done = false;
    void waitForFirstScreenImages(() => images).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toBe(false);
    images[0]!.complete = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(true);
  });

  it("не раньше минимальной паузы, даже если картинок ещё нет (лента не отрисована)", async () => {
    let done = false;
    void waitForFirstScreenImages(() => [], { minMs: 1_000 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(700);
    expect(done).toBe(true);
  });

  it("картинка так и не загрузилась — ждём не дольше предела", async () => {
    let done = false;
    void waitForFirstScreenImages(() => [image(false)], { maxMs: 8_000 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(true);
  });

  it("новые картинки появились, пока ждали (лента дорисовалась), — ждём и их", async () => {
    const images = [image(true)];
    let done = false;
    void waitForFirstScreenImages(() => images, { minMs: 500 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(300);
    images.push(image(false));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(false);
    images[1]!.complete = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(true);
  });

  it("картинка в очереди без src: у неё complete=true, но она не загружена — ждём, пока src появится и картинка загрузится", async () => {
    const queued = { complete: true, src: "", getAttribute(name: string) { return name === "src" ? this.src || null : null; } };
    let done = false;
    void waitForFirstScreenImages(() => [queued], { minMs: 500 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toBe(false);
    queued.src = "/img/1.webp";
    queued.complete = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    queued.complete = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(true);
  });

  it("картинка без src так и не получила его — ждём не дольше предела", async () => {
    const queued = { complete: true, getAttribute: () => "" };
    let done = false;
    void waitForFirstScreenImages(() => [queued], { maxMs: 8_000 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(true);
  });
});
