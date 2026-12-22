// Очередь maxInFlight = 1 на один MCP-набор ключей с естественной паузой между submit и безопасным шагом poll.

export type PacingCategory = "submit" | "poll" | "other";

export type PacingQueueOptions = {
  submitGapMinMs?: number;
  submitGapMaxMs?: number;
  pollGapMinMs?: number;
  pollGapMaxMs?: number;
  waitTouchIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

export type PacingRunOptions = {
  touch?: () => Promise<void> | void;
  wasSkipped?: (result: unknown) => boolean;
};

export type PacingQueue = {
  run<T>(category: PacingCategory, work: () => Promise<T>, options?: PacingRunOptions): Promise<T>;
  inFlight(): number;
  pending(): number;
  drain(): Promise<void>;
};

export const DEFAULT_SUBMIT_GAP_MIN_MS = 2_500;
export const DEFAULT_SUBMIT_GAP_MAX_MS = 5_000;
export const DEFAULT_POLL_GAP_MIN_MS = 300;
export const DEFAULT_POLL_GAP_MAX_MS = 700;
const DEFAULT_WAIT_TOUCH_INTERVAL_MS = 25_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function pickPacingGap(minMs: number, maxMs: number, random: () => number): number {
  const lo = Math.max(0, minMs);
  const hi = Math.max(lo, maxMs);
  if (hi === 0 || hi === lo) return hi;
  return Math.round(lo + Math.min(1, Math.max(0, random())) * (hi - lo));
}

export function createPacingQueue(options: PacingQueueOptions = {}): PacingQueue {
  const submitMin = options.submitGapMinMs ?? DEFAULT_SUBMIT_GAP_MIN_MS;
  const submitMax = options.submitGapMaxMs ?? DEFAULT_SUBMIT_GAP_MAX_MS;
  const pollMin = options.pollGapMinMs ?? DEFAULT_POLL_GAP_MIN_MS;
  const pollMax = options.pollGapMaxMs ?? DEFAULT_POLL_GAP_MAX_MS;
  const waitTouchMs = options.waitTouchIntervalMs ?? DEFAULT_WAIT_TOUCH_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;

  let tail: Promise<void> = Promise.resolve();
  let active = 0;
  let queued = 0;
  let lastSubmitEndedAt: number | null = null;
  let lastPollEndedAt: number | null = null;
  const waitingTouches = new Set<() => void>();

  async function waitGap(category: PacingCategory): Promise<void> {
    const last = category === "submit" ? lastSubmitEndedAt : lastPollEndedAt;
    if (last === null) return;
    const gap = category === "submit" ? pickPacingGap(submitMin, submitMax, random) : pickPacingGap(pollMin, pollMax, random);
    const waitMs = last + gap - now();
    if (waitMs > 0) await sleep(waitMs);
  }

  function run<T>(category: PacingCategory, work: () => Promise<T>, runOptions?: PacingRunOptions): Promise<T> {
    queued++;
    const previous = tail;
    let releaseTail!: () => void;
    tail = new Promise<void>((resolve) => { releaseTail = resolve; });

    const fireTouch = runOptions?.touch ? () => { void Promise.resolve(runOptions.touch?.()).catch(() => {}); } : null;
    let touchTimer: NodeJS.Timeout | null = null;
    if (fireTouch) {
      waitingTouches.add(fireTouch);
      if (waitTouchMs > 0) {
        touchTimer = setInterval(fireTouch, waitTouchMs);
        touchTimer.unref();
      }
    }
    const stopTouch = () => {
      if (fireTouch) waitingTouches.delete(fireTouch);
      if (touchTimer) { clearInterval(touchTimer); touchTimer = null; }
    };

    return previous.then(async () => {
      queued--;
      active++;
      let skipped = false;
      try {
        if (fireTouch) {
          waitingTouches.delete(fireTouch);
          await Promise.resolve(runOptions!.touch!()).catch(() => {});
        }
        await waitGap(category);
        const result = await work();
        skipped = Boolean(runOptions?.wasSkipped?.(result));
        return result;
      } finally {
        stopTouch();
        if (!skipped) {
          if (category === "submit") lastSubmitEndedAt = now();
          else lastPollEndedAt = now();
        }
        active--;
        for (const notify of waitingTouches) notify();
        releaseTail();
      }
    });
  }

  return { run, inFlight: () => active, pending: () => queued, drain: async () => { await tail; } };
}
