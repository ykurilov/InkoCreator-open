import { ignoreChunkFailure, noticeChunkFailure } from "./staleBuildReload";

export const REOPEN_AFTER_FAILURE_MS = 1_000;
export type ChunkRead<T> = { component: T } | { failed: true } | { pending: Promise<void> };

export function chunkLoader<T>(load: () => Promise<{ default: T }>) {
  let component: T | undefined;
  let pending: Promise<void> | undefined;
  let failedAt: number | null = null;
  let awaited = false;
  let silentlyFailed = false;

  const start = () =>
    (pending ??= load().then(
      (module) => { component = module.default; pending = undefined; },
      (error: unknown) => {
        pending = undefined;
        if (!awaited) {
          silentlyFailed = true;
          return ignoreChunkFailure(error);
        }
        awaited = false;
        failedAt = Date.now();
        noticeChunkFailure(error);
      },
    ));

  return {
    read(): ChunkRead<T> {
      if (component !== undefined) return { component };
      if (failedAt !== null) return { failed: true };
      silentlyFailed = false;
      const loading = start();
      awaited = true;
      return { pending: loading };
    },
    preload: (): Promise<void> => (component !== undefined || failedAt !== null || silentlyFailed ? Promise.resolve() : start()),
    retry() { failedAt = null; silentlyFailed = false; },
    opened() {
      silentlyFailed = false;
      if (failedAt !== null && Date.now() - failedAt >= REOPEN_AFTER_FAILURE_MS) failedAt = null;
    },
  };
}
