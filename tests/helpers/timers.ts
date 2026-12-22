import type { Clock } from "@server/deps";
import type { JobTimers } from "@server/generation/jobs";

/** Часы, которые идут только по команде теста. */
export function createManualClock(start = new Date("2026-10-31T10:00:00Z")) {
  let now = start.getTime();
  const clock: Clock & { advance(ms: number): void; ms(): number } = {
    now: () => new Date(now),
    advance: (ms) => void (now += ms),
    ms: () => now,
  };
  return clock;
}

type Pending = { id: number; at: number; fn: () => void; ms: number };

/**
 * Таймеры, которые срабатывают только по `fireNext()`: часы переводятся на момент срабатывания.
 * Так тест проверяет паузы опроса и сроки без настоящего ожидания.
 */
export function createManualTimers(clock: ReturnType<typeof createManualClock>) {
  let seq = 0;
  const pending: Pending[] = [];
  const timers: JobTimers & {
    pending(): { ms: number; inMs: number }[];
    fireNext(): number | null;
  } = {
    setTimeout(fn, ms) {
      const entry = { id: ++seq, at: clock.ms() + ms, fn, ms };
      pending.push(entry);
      return entry.id;
    },
    clearTimeout(handle) {
      const index = pending.findIndex((entry) => entry.id === handle);
      if (index >= 0) pending.splice(index, 1);
    },
    pending: () => pending.map((entry) => ({ ms: entry.ms, inMs: entry.at - clock.ms() })),
    /** Сработать ближайшему таймеру. Возвращает его паузу (как её задал код) или null, если таймеров нет. */
    fireNext() {
      if (pending.length === 0) return null;
      pending.sort((a, b) => a.at - b.at || a.id - b.id);
      const entry = pending.shift()!;
      if (entry.at > clock.ms()) clock.advance(entry.at - clock.ms());
      entry.fn();
      return entry.ms;
    },
  };
  return timers;
}
