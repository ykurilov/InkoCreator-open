import type { Config } from "../config.ts";
import { logError } from "../error-log/index.ts";
import { storageFor } from "./storage-for.ts";

export async function deleteFiles(config: Config, keys: string[]): Promise<string[]> {
  const storage = storageFor(config);
  const outcomes = await Promise.allSettled(keys.map((k) => storage.delete(k)));
  return keys.filter((_, i) => outcomes[i]!.status === "rejected");
}

export async function dropUnreferencedFiles(config: Config, keys: readonly (string | null | undefined)[], referenced: () => Promise<boolean>, module: string): Promise<void> {
  const present = keys.filter((k): k is string => !!k);
  if (present.length === 0) return;
  try {
    if (await referenced()) return;
  } catch (error) {
    for (const key of present) logError("files.cleanup_unchecked", error, { module, details: { key } });
    return;
  }
  const left = await deleteFiles(config, present).catch(() => present);
  for (const key of left) logError("files.cleanup_failed", undefined, { module, details: { key } });
}

export async function settleFreshWrites(
  config: Config,
  keys: readonly string[],
  writes: readonly Promise<unknown>[],
  module: string,
  referenced?: (keys: readonly string[]) => Promise<boolean>,
): Promise<void> {
  const failed = (await Promise.allSettled(writes)).find((o) => o.status === "rejected");
  if (!failed) return;
  await dropUnreferencedFiles(config, keys, async () => (referenced ? referenced(keys) : false), module);
  throw failed.reason;
}
