import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { listS3Objects, uploadFile } from "./s3.ts";
import { mimeOfKey } from "./storage.ts";

export type CopyReport = {
  local: { files: number; bytes: number };
  alreadyThere: number;
  uploaded: { files: number; bytes: number };
  failed: { key: string; error: string }[];
  missing: string[];
  sizeMismatch: string[];
  onlyInBucket: number;
};

export type CopyOptions = { dir: string; client: S3Client; bucket: string; prefix?: string; write: boolean; concurrency?: number; log?: (line: string) => void };

async function listLocal(root: string): Promise<Map<string, number>> {
  const files = new Map<string, number>();
  async function walk(rel: string) {
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
      const key = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (key !== ".tmp") await walk(key); }
      else if (e.isFile() && !key.startsWith(".tmp/") && !key.endsWith(".tmp")) {
        const info = await stat(path.join(root, key)).catch(() => null);
        if (info) files.set(key, info.size);
      }
    }
  }
  await walk("");
  return files;
}

function compare(local: Map<string, number>, remote: Map<string, number>, prefix: string) {
  const missing: string[] = [];
  const sizeMismatch: string[] = [];
  for (const [key, size] of local) {
    const there = remote.get(prefix + key);
    if (there === undefined) missing.push(key);
    else if (there !== size) sizeMismatch.push(key);
  }
  const localKeys = new Set([...local.keys()].map((k) => prefix + k));
  return { missing, sizeMismatch, onlyInBucket: [...remote.keys()].filter((k) => !localKeys.has(k)).length };
}

export async function copyFilesToS3(options: CopyOptions): Promise<CopyReport> {
  const { dir, client, bucket, write, prefix = "", log = () => {} } = options;
  const root = path.resolve(dir);
  const local = await listLocal(root);
  const localBytes = [...local.values()].reduce((s, n) => s + n, 0);
  log(`на диске: ${local.size} файлов, ${formatBytes(localBytes)}`);
  const before = compare(local, await listS3Objects(client, bucket, prefix), prefix);
  const todo = [...before.missing, ...before.sizeMismatch];
  log(`в бакете уже есть: ${local.size - todo.length}; не хватает: ${before.missing.length}; другого размера: ${before.sizeMismatch.length}`);
  const report: CopyReport = { local: { files: local.size, bytes: localBytes }, alreadyThere: local.size - todo.length, uploaded: { files: 0, bytes: 0 }, failed: [], ...before };
  if (!write) return report;

  let next = 0;
  let lastLog = Date.now();
  const worker = async () => {
    while (next < todo.length) {
      const key = todo[next++]!;
      try {
        await uploadFile(client, bucket, prefix + key, path.join(root, key), mimeOfKey(key));
        report.uploaded.files++;
        report.uploaded.bytes += local.get(key)!;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") report.failed.push({ key, error: (error as Error).message });
      }
      if (Date.now() - lastLog > 10_000) {
        lastLog = Date.now();
        log(`перенесено ${report.uploaded.files} из ${todo.length} (${formatBytes(report.uploaded.bytes)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency ?? 16 }, worker));
  log(`перенесено ${report.uploaded.files} файлов (${formatBytes(report.uploaded.bytes)}), ошибок: ${report.failed.length}`);
  return { ...report, ...compare(await listLocal(root), await listS3Objects(client, bucket, prefix), prefix) };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
}
