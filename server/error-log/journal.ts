// Файлы журнала на диске с дневными и общим потолками, асинхронным дренажом и flushSync.
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { systemClock, type Clock } from "../deps.ts";
import type { ErrorRecord } from "./record.ts";

export type Journal = { write(record: ErrorRecord): void; flush(): Promise<void>; flushSync(): void };
export const JOURNAL_FILE = /^(\d{4}-\d{2}-\d{2})\.[\w.-]+\.jsonl$/;
const DAY_MS = 86_400_000;
type Lane = { file: string; size: number; max: number; full: boolean };

export function createJournal(options: {
  dir: string; instance: string; clock?: Clock; retentionDays?: number;
  maxBytesPerDay?: number; maxBrowserBytesPerDay?: number; maxFolderBytes?: number; maxPendingBytes?: number;
}): Journal {
  const {
    dir, instance, clock = systemClock, retentionDays = 14,
    maxBytesPerDay = 50 * 1024 * 1024, maxBrowserBytesPerDay = 5 * 1024 * 1024,
    maxFolderBytes = 500 * 1024 * 1024, maxPendingBytes = 8 * 1024 * 1024,
  } = options;

  let day = "", folderBytes = 0, folderFull = false, pendingBytes = 0, broken = false;
  let server: Lane = { file: "", size: 0, max: maxBytesPerDay, full: false };
  let browser: Lane = { file: "", size: 0, max: maxBrowserBytesPerDay, full: false };
  let pending = new Map<string, string[]>();
  let draining: Promise<void> | null = null;

  const report = (what: string, error: unknown) => {
    if (!broken) process.stderr.write(`error-log: ${what} (${dir}): ${error instanceof Error ? error.message : error}\n`);
    broken = true;
  };
  const sizeOf = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
  const remove = (name: string) => { try { unlinkSync(join(dir, name)); return true; } catch { return false; } };

  function journalFiles() {
    try {
      return readdirSync(dir)
        .flatMap((name) => { const date = JOURNAL_FILE.exec(name)?.[1]; return date ? [{ name, date, size: sizeOf(join(dir, name)) }] : []; })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch { return []; }
  }

  function tidy() {
    const oldest = Date.parse(day) - (retentionDays - 1) * DAY_MS;
    let total = pendingBytes;
    const past: { name: string; size: number }[] = [];
    for (const file of journalFiles()) {
      if (Date.parse(file.date) < oldest && remove(file.name)) continue;
      total += file.size;
      if (file.date < day) past.push(file);
    }
    for (const file of past) {
      if (total <= maxFolderBytes) break;
      if (remove(file.name)) total -= file.size;
    }
    folderBytes = total;
  }

  function openDay(today: string) {
    day = today;
    server = { file: join(dir, `${today}.${instance}.jsonl`), size: 0, max: maxBytesPerDay, full: false };
    browser = { file: join(dir, `${today}.${instance}.browser.jsonl`), size: 0, max: maxBrowserBytesPerDay, full: false };
    folderFull = false;
    try { mkdirSync(dir, { recursive: true }); } catch (error) { report("папка не создана", error); }
    server.size = sizeOf(server.file);
    browser.size = sizeOf(browser.file);
    tidy();
  }

  function schedule() {
    draining ??= new Promise<void>((r) => setImmediate(r)).then(drain).finally(() => { draining = null; if (pending.size > 0) schedule(); });
  }

  function enqueue(lane: Lane, line: string) {
    const bytes = Buffer.byteLength(line);
    const lines = pending.get(lane.file);
    if (lines) lines.push(line); else pending.set(lane.file, [line]);
    lane.size += bytes; folderBytes += bytes; pendingBytes += bytes;
    schedule();
  }

  async function drain() {
    while (pending.size > 0) {
      const batch = pending;
      pending = new Map();
      for (const [file, lines] of batch) {
        const text = lines.join("");
        try {
          try { await appendFile(file, text); } catch { await mkdir(dir, { recursive: true }); await appendFile(file, text); }
          broken = false;
        } catch (error) { report("не записано", error); }
        pendingBytes -= Buffer.byteLength(text);
      }
    }
  }

  const marker = (event: string, message: string) =>
    `${JSON.stringify({ time: clock.now().toISOString(), level: "warn", event, message, instance })}\n`;

  return {
    write(record) {
      try {
        const today = clock.now().toISOString().slice(0, 10);
        if (today !== day) openDay(today);
        const lane = record.module === "browser" || record.event.startsWith("browser.") ? browser : server;
        const line = `${JSON.stringify(record)}\n`, bytes = Buffer.byteLength(line);
        if (!record.money) {
          if (lane.full) return;
          if (lane.size + bytes > lane.max) {
            lane.full = true;
            enqueue(lane, marker("error_log.day_full", `потолок дня ${lane.max} Б: дальше только «деньги»`));
            return;
          }
          if (folderFull) return;
          if (folderBytes + bytes > maxFolderBytes) {
            tidy();
            if (folderBytes + bytes > maxFolderBytes) {
              folderFull = true;
              enqueue(server, marker("error_log.folder_full", `потолок папки ${maxFolderBytes} Б: дальше только «деньги»`));
              return;
            }
          }
          if (pendingBytes + bytes > maxPendingBytes) return;
        }
        enqueue(lane, line);
      } catch (error) { report("запись не принята", error); }
    },
    async flush() { while (draining) await draining; },
    flushSync() {
      const batch = pending;
      pending = new Map();
      for (const [file, lines] of batch) {
        const text = lines.join("");
        try { mkdirSync(dir, { recursive: true }); appendFileSync(file, text); } catch (error) { report("не записано при выходе", error); }
        pendingBytes -= Buffer.byteLength(text);
      }
    },
  };
}
