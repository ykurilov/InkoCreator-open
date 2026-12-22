export type ConnectionInfo = { effectiveType?: string; saveData?: boolean };

const SLOWEST = new Set(["slow-2g", "2g"]);
type Loadable = { complete: boolean; getAttribute?: (name: string) => string | null };

export const currentConnection = (): ConnectionInfo | undefined =>
  typeof navigator === "undefined" ? undefined : (navigator as Navigator & { connection?: ConnectionInfo }).connection;

export const allowIntentPreload = (connection: ConnectionInfo | undefined): boolean => connection?.saveData !== true;

export const allowIdlePreload = (connection: ConnectionInfo | undefined): boolean =>
  allowIntentPreload(connection) && !SLOWEST.has(connection?.effectiveType ?? "");

const loaded = (image: Loadable) => image.complete && (image.getAttribute === undefined || !!image.getAttribute("src"));

export function waitForFirstScreenImages(
  images: () => readonly Loadable[],
  { minMs = 1_000, maxMs = 8_000, pollMs = 250 }: { minMs?: number; maxMs?: number; pollMs?: number } = {},
): Promise<void> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const check = () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= maxMs || (elapsed >= minMs && images().every(loaded))) return resolve();
      setTimeout(check, pollMs);
    };
    setTimeout(check, pollMs);
  });
}

export function visibleImages(): HTMLImageElement[] {
  return [...document.images].filter((image) => {
    const box = image.getBoundingClientRect();
    return box.bottom > 0 && box.top < window.innerHeight && box.width > 0;
  });
}
