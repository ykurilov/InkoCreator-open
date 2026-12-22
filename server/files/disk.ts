import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { resolveRange } from "./range.ts";
import { mimeOfKey, type FileStorage } from "./storage.ts";

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const tempPathFor = (full: string) => `${full}.${randomUUID()}.tmp`;

export function createDiskStorage(dir: string): FileStorage {
  const root = path.resolve(dir);
  const fullPath = (key: string) => {
    const full = path.resolve(root, key);
    if (!full.startsWith(root + path.sep)) throw new Error(`ключ вне папки файлов: ${key}`);
    return full;
  };
  const storage: FileStorage = {
    async put(key, data) {
      const full = fullPath(key);
      await mkdir(path.dirname(full), { recursive: true });
      const temp = tempPathFor(full);
      try {
        await writeFile(temp, data);
        await rename(temp, full);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    },
    async putFile(key, sourcePath) {
      const full = fullPath(key);
      await mkdir(path.dirname(full), { recursive: true });
      try { await rename(sourcePath, full); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
        const temp = tempPathFor(full);
        try {
          await copyFile(sourcePath, temp);
          await rename(temp, full);
        } catch (error) {
          await rm(temp, { force: true }).catch(() => {});
          throw error;
        }
        await rm(sourcePath, { force: true });
      }
    },
    async get(key) {
      try { return { data: await readFile(fullPath(key)), mime: mimeOfKey(key) }; } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async stat(key) {
      try {
        const info = await stat(fullPath(key));
        return info.isFile() ? { size: info.size, mime: mimeOfKey(key) } : null;
      } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async open(key, range) {
      const info = await storage.stat(key);
      if (!info) return null;
      const requested = resolveRange(range, info.size);
      if (requested.kind === "unsatisfiable") return { unsatisfiable: true, size: info.size };
      const part = requested.kind === "partial" ? requested.range : undefined;
      return { body: Readable.toWeb(createReadStream(fullPath(key), part)) as ReadableStream<Uint8Array>, size: info.size, mime: info.mime, ...(part && { range: part }) };
    },
    async delete(key) { await rm(fullPath(key), { force: true }); },
  };
  return storage;
}
