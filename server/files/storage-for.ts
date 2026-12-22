import type { Config } from "../config.ts";
import { createDiskStorage } from "./disk.ts";
import { createS3Storage } from "./s3.ts";
import type { FileStorage } from "./storage.ts";

const storages = new Map<string, FileStorage>();

export function storageFor(config: Config): FileStorage {
  const { s3, dir } = config.files;
  const id = s3 ? `s3:${s3.endpoint}/${s3.bucket}/${s3.prefix ?? ""}|${dir}` : `disk:${dir}`;
  let storage = storages.get(id);
  if (!storage) {
    storage = s3 ? withDiskFallback(createS3Storage(s3), createDiskStorage(dir)) : createDiskStorage(dir);
    storages.set(id, storage);
  }
  return storage;
}

export function withDiskFallback(bucket: FileStorage, disk: FileStorage): FileStorage {
  return {
    put: (key, data, mime) => bucket.put(key, data, mime),
    putFile: (key, sourcePath, mime) => bucket.putFile(key, sourcePath, mime),
    get: async (key) => (await bucket.get(key)) ?? disk.get(key),
    stat: async (key) => (await bucket.stat(key)) ?? disk.stat(key),
    open: async (key, range) => (await bucket.open(key, range)) ?? disk.open(key, range),
    async delete(key) { await Promise.all([bucket.delete(key), disk.delete(key)]); },
  };
}
