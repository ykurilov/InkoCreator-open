// Лента для замеров: 40 работ с «фотографиями» весом как на проде (миниатюра около 34 КБ, превью около 300 КБ) —
// у подделки картинки почти пустые и весят байты. Общая для scripts/measure/feed-images.ts и entry.ts.
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { request as playwrightRequest } from "@playwright/test";
import { feedPageSchema, type FeedItem } from "../../shared/api/feed.ts";
import { processImage } from "../../server/files/images.ts";
import { launchBody } from "../../tests/helpers/generations.ts";

const WORKS = 40;
const ASPECTS = ["1:1", "3:4", "9:16", "16:9", "4:3"] as const;

// Повторяемый случайный ряд: одинаковые картинки в замерах до и после.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

async function noiseLayer(width: number, height: number, cell: number, next: () => number) {
  const w = Math.max(2, Math.round(width / cell));
  const h = Math.max(2, Math.round(height / cell));
  const bytes = Buffer.alloc(w * h * 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(next() * 256);
  return sharp(bytes, { raw: { width: w, height: h, channels: 3 } }).resize(width, height, { kernel: "cubic" }).png().toBuffer();
}

/** «Фотография»: крупные пятна, помельче и зерно. Подобрано под вес ленты прода: 480 — около 34 КБ, 1600 — около 300 КБ. */
async function photo(width: number, height: number, seed: number): Promise<Buffer> {
  const next = random(seed);
  const [large, middle] = await Promise.all([noiseLayer(width, height, 64, next), noiseLayer(width, height, 28, next)]);
  const grain = await sharp({ create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 15 } } })
    .png()
    .toBuffer();
  return sharp(large).composite([{ input: middle, blend: "soft-light" }, { input: grain, blend: "soft-light" }]).png().toBuffer();
}

const keyOf = (url: string) => decodeURIComponent(new URL(url, "http://x").pathname.replace(/^\/files\//, ""));

/** Лента уже наполнена прошлым замером на этом сервере — null, иначе её работы. */
export async function seed(base: string, email: string): Promise<FeedItem[] | null> {
  const api = await playwrightRequest.newContext({ baseURL: base });
  await api.post("/api/test/login", { data: { email, balance: 10_000_000 } });
  const existing = feedPageSchema.parse(await (await api.get("/api/feed?tab=all")).json()).items;
  if (existing.length >= WORKS) {
    await api.dispose();
    return null;
  }
  for (let i = 0; i < WORKS / 4; i++) {
    const body = launchBody({ count: 4, aspect: ASPECTS[i % ASPECTS.length], resolution: "2K", prompt: `[fake-size:full] замер ${i}` });
    const response = await api.post("/api/generations", { data: body });
    if (response.status() !== 201) throw new Error(`запуск ${i}: ${response.status()} ${await response.text()}`);
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    const items = feedPageSchema.parse(await (await api.get("/api/feed?tab=all")).json()).items;
    if (items.filter((item) => item.status === "ready").length >= WORKS) {
      await api.dispose();
      return items;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("работы не готовы");
}

/** Папка файлов сервера: задана или самая свежая в tmp/e2e-files (её заводит scripts/e2e-server.ts). */
async function filesDirOf(): Promise<string> {
  if (process.env.MEASURE_FILES_DIR) return process.env.MEASURE_FILES_DIR;
  const root = "tmp/e2e-files";
  const dirs = await Promise.all((await readdir(root)).map(async (name) => ({ name, at: (await stat(path.join(root, name))).mtimeMs })));
  const newest = dirs.sort((a, b) => b.at - a.at)[0];
  if (!newest) throw new Error("нет папки файлов сервера: задайте MEASURE_FILES_DIR");
  return path.join(root, newest.name);
}

export async function replaceImages(items: FeedItem[]) {
  const filesDir = await filesDirOf();
  const weights = { thumb: 0, middle: 0, preview: 0 };
  for (const [index, item] of items.entries()) {
    const processed = await processImage(await photo(item.width, item.height, index + 1));
    for (const [url, bytes, size] of [
      [item.thumbUrl, processed.thumb, "thumb"],
      [item.middleUrl, processed.middle, "middle"],
      [item.previewUrl, processed.preview, "preview"],
    ] as const) {
      if (!url) continue;
      const full = path.resolve(filesDir, keyOf(url));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, bytes);
      weights[size] += bytes.length;
    }
  }
  const kb = (bytes: number) => Math.round(bytes / items.length / 1024);
  console.log(`картинки заменены: в среднем миниатюра ${kb(weights.thumb)} КБ, средний ${kb(weights.middle)} КБ, превью ${kb(weights.preview)} КБ`);
}

