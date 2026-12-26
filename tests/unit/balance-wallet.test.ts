import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expiringNote } from "@/app/BalanceChip";
import { queryKeys } from "@/lib/bootstrap";
import { scheduleCreditsExpiryRefresh } from "@/lib/wallet";

describe("expiringNote", () => {
  it("возвращает null, если срочных кредитов нет или дата пуста", () => {
    expect(expiringNote(undefined)).toBeNull();
    expect(expiringNote({ amount: 0, expiresAt: "2026-12-30T20:59:59.000Z" })).toBeNull();
    expect(expiringNote({ amount: 100, expiresAt: null })).toBeNull();
  });

  it("честно указывает ближайшее сгорание, не обещая сгорания всей суммы в одну дату", () => {
    const note = expiringNote({ amount: 1000, expiresAt: "2026-05-15T12:00:00.000Z" });
    expect(note).toMatch(/^Из них со сроком 1[\s\u00A0\u202F]000, ближайшее сгорание 15 мая$/);
    expect(note).not.toContain("сгорят");

    const rubNote = expiringNote(
      { amount: 5000, expiresAt: "2026-05-15T12:00:00.000Z" },
      { creditCurrency: "RUB", creditScale: 1 / 500 },
    );
    expect(rubNote).toMatch(/^Из них со сроком 10,00[\s\u00A0\u202F]₽, ближайшее сгорание 15 мая$/);
  });
});

describe("scheduleCreditsExpiryRefresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("обновляет баланс после срока сгорания больше 24,85 суток через цепочку таймеров", async () => {
    const start = Date.parse("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(start);

    const fortyDaysMs = 40 * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(start + fortyDaysMs).toISOString();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ balance: 50, expiring: { amount: 0, expiresAt: null } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient();
    const stop = scheduleCreditsExpiryRefresh(client, expiresAt);

    // Через 25 суток (первый промежуточный шаг > 24.85 дня) баланс ещё не запрашивался.
    await vi.advanceTimersByTimeAsync(25 * 24 * 60 * 60 * 1000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Через 40 суток + 2 секунды — всё ещё рано (ждём AFTER_EXPIRY_MS = 3000ms).
    await vi.advanceTimersByTimeAsync(15 * 24 * 60 * 60 * 1000 + 2_000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Через ещё 1.5 секунды таймер срабатывает и обновляет кэш кошелька.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(queryKeys.balance)).toBe(50);
    expect(client.getQueryData(queryKeys.expiring)).toEqual({ amount: 0, expiresAt: null });

    stop();
  });

  it("отмена очищает промежуточный таймер, и баланс не запрашивается", async () => {
    const start = Date.parse("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(start);

    const expiresAt = new Date(start + 35 * 24 * 60 * 60 * 1000).toISOString();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient();
    const stop = scheduleCreditsExpiryRefresh(client, expiresAt);

    await vi.advanceTimersByTimeAsync(25 * 24 * 60 * 60 * 1000);
    stop();
    await vi.advanceTimersByTimeAsync(15 * 24 * 60 * 60 * 1000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
