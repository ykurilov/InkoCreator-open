// LRU-кэш og.jpg публикаций в памяти с дедупликацией параллельных запросов.
export const OG_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export type OgCache = { get(key: string, make: () => Promise<Buffer>): Promise<Buffer> };

export function createOgCache(maxBytes = OG_CACHE_MAX_BYTES): OgCache {
  const ready = new Map<string, Buffer>(), pending = new Map<string, Promise<Buffer>>();
  let bytes = 0;

  const remember = (key: string, image: Buffer) => {
    if (image.length > maxBytes) return;
    ready.set(key, image);
    bytes += image.length;
    for (const [oldKey, old] of ready) {
      if (bytes <= maxBytes) break;
      ready.delete(oldKey);
      bytes -= old.length;
    }
  };

  return {
    async get(key, make) {
      const hit = ready.get(key);
      if (hit) { ready.delete(key); ready.set(key, hit); return hit; }
      const running = pending.get(key);
      if (running) return running;
      const job = make().then((img) => (remember(key, img), img)).finally(() => pending.delete(key));
      pending.set(key, job);
      return job;
    },
  };
}
