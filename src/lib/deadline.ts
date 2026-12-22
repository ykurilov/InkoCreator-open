export async function withDeadline<T>(
  send: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs: number; timedOut: () => Error; lost?: (error: unknown) => Error | undefined },
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
  let expire = () => {};
  try {
    return await Promise.race([
      send(deadline.signal),
      new Promise<never>((_, reject) => {
        expire = () => reject(options.timedOut());
        deadline.signal.addEventListener("abort", expire, { once: true });
      }),
    ]);
  } catch (error) {
    if (!options.lost) throw error;
    if (deadline.signal.aborted) throw options.timedOut();
    throw options.lost(error) ?? error;
  } finally {
    clearTimeout(timer);
    deadline.signal.removeEventListener("abort", expire);
  }
}
