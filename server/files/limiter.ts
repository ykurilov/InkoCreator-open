export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/** Не больше `limit` задач одновременно, остальные ждут в порядке прихода. */
export function createLimiter(limit: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Место передаётся ждущему напрямую: никто не успеет вклиниться между освобождением и занятием.
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}
