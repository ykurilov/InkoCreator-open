// Замер ленты на медленной сети (как в удалённом регионе: около 280 мс на круг, около 2 Мбит/с): когда пришла первая
// видимая картинка и все видимые, сколько ждали запросы данных, сколько ушло на картинки. Каждый проход — новый
// браузер без кэша, Chrome for Testing без окна, экран Mac 1920×992 с плотностью 2.
//
// Запуск рядом с сервером браузерных тестов (scripts/e2e-server.ts, он пишет файлы в tmp/e2e-files/<база>):
//   MEASURE_BASE=http://127.0.0.1:3210 MEASURE_RUNS=7 MEASURE_LABEL=после tsx scripts/measure/feed-images.ts
// Первым делом скрипт наполняет ленту 40 работами и заменяет их картинки «фотографиями» с весом как на проде
// (миниатюра около 34 КБ, превью около 300 КБ): у подделки картинки почти пустые и весят байты.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";
import { replaceImages, seed } from "./seed-feed.ts";

const base = process.env.MEASURE_BASE ?? "http://127.0.0.1:3210";
const runs = Number(process.env.MEASURE_RUNS ?? 7);
const label = process.env.MEASURE_LABEL ?? "замер";
const out = process.env.MEASURE_OUT ?? `tmp/measure-feed-${label}.json`;
// Свой пользователь на каждый запуск сервера: база переживает перезапуск, а файлы картинок — нет.
const email = `measure-feed-${process.env.MEASURE_SERVER_RUN ?? "single"}@test.local`;
// MEASURE_NETWORK=fast — без эмуляции сети; MEASURE_CACHE=warm — второй заход с картинками в кэше браузера;
// MEASURE_VIEWPORT=2560x1440 — большой экран.
const SLOW = { offline: false, latency: 280, downloadThroughput: 2_000_000 / 8, uploadThroughput: 1_000_000 / 8 };
const NETWORK = process.env.MEASURE_NETWORK === "fast" ? null : SLOW;
const WARM = process.env.MEASURE_CACHE === "warm";
const [viewWidth, viewHeight] = (process.env.MEASURE_VIEWPORT ?? "1920x992").split("x").map(Number) as [number, number];

type Run = { firstVisibleMs: number; allVisibleMs: number; sharpMs: number; probeMs: number; visible: number; imageKbUntilAllVisible: number; slowestApiMs: number; api: { path: string; ms: number }[] };

/** Все карточки на экране показали картинку. Выполняется в странице. */
function allVisibleLoaded() {
  const cells = [...document.querySelectorAll<HTMLElement>("[data-result-id]")].filter((cell) => {
    const box = cell.getBoundingClientRect();
    return box.bottom > 0 && box.top < window.innerHeight;
  });
  return cells.length > 0 && cells.every((cell) => cell.querySelector("img.is-loaded"));
}

async function measureOnce(): Promise<Run> {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: base, viewport: { width: viewWidth, height: viewHeight }, deviceScaleFactor: 2 });
    await context.request.post("/api/test/login", { data: { email, balance: 10_000_000 } });
    // Когда картинка карточки впервые показалась (у «сначала 480» — миниатюра).
    await context.addInitScript(() => {
      const loadedAt = new Map<Element, number>();
      (window as unknown as { __loadedAt: Map<Element, number> }).__loadedAt = loadedAt;
      document.addEventListener("load", (event) => {
        if (event.target instanceof HTMLImageElement && !loadedAt.has(event.target)) loadedAt.set(event.target, performance.now());
      }, true);
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    if (NETWORK) await cdp.send("Network.emulateNetworkConditions", NETWORK);
    if (WARM) {
      await page.goto("/");
      await page.waitForFunction(allVisibleLoaded, undefined, { timeout: 240_000, polling: 100 });
      await page.waitForLoadState("networkidle", { timeout: 240_000 }).catch(() => {});
      await page.goto("about:blank");
    }
    await page.goto("/", { waitUntil: "commit" });
    await page.locator("[data-testid=card-ready]").first().waitFor({ timeout: 60_000 });
    // Запрос данных посреди загрузки ленты — как список чатов или настройки: сколько он ждёт за картинками.
    const probe = page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const started = performance.now();
      await fetch("/api/auth/me", { cache: "no-store" });
      return Math.round(performance.now() - started);
    });
    await page.waitForFunction(allVisibleLoaded, undefined, { timeout: NETWORK ? 240_000 : 60_000, polling: 100 }).catch(async (error) => {
      // Какие видимые так и не показали картинку — чтобы понять зависание.
      const stuck = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("[data-result-id]")]
          .filter((cell) => {
            const box = cell.getBoundingClientRect();
            return box.bottom > 0 && box.top < window.innerHeight && !cell.querySelector("img.is-loaded");
          })
          .map((cell) => {
            const img = cell.querySelector("img");
            const box = cell.getBoundingClientRect();
            return { top: Math.round(box.top), h: Math.round(box.height), img: img && { src: img.getAttribute("src"), complete: img.complete, w: img.naturalWidth, cls: img.className, loading: img.loading } };
          }),
      );
      console.error("не показались:", JSON.stringify(stuck));
      throw error;
    });
    // Резкие: у видимых стоит полный набор размеров и картинка из него пришла (у «сначала 480» набор ставится позже).
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll<HTMLElement>("[data-result-id]")]
          .filter((cell) => {
            const box = cell.getBoundingClientRect();
            return box.bottom > 0 && box.top < window.innerHeight;
          })
          .every((cell) => {
            const img = cell.querySelector("img")!;
            return img.srcset !== "" && img.complete && img.naturalWidth > 0;
          }),
      undefined,
      { timeout: 240_000, polling: 100 },
    );
    const probeMs = await probe;
    const measured = await page.evaluate(() => {
      const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const byUrl = new Map(entries.map((entry) => [entry.name, entry]));
      const visible = [...document.querySelectorAll<HTMLElement>("[data-result-id]")].filter((cell) => {
        const box = cell.getBoundingClientRect();
        return box.bottom > 0 && box.top < window.innerHeight;
      });
      const loadedAt = (window as unknown as { __loadedAt: Map<Element, number> }).__loadedAt;
      const ends = visible.map((cell) => loadedAt.get(cell.querySelector("img")!) ?? NaN);
      const allVisible = Math.max(...ends);
      const sharpMs = Math.max(...visible.map((cell) => byUrl.get(cell.querySelector("img")!.currentSrc)?.responseEnd ?? NaN));
      const images = entries.filter((entry) => entry.name.includes("/files/") && entry.responseEnd <= allVisible + 1);
      const api = entries
        .filter((entry) => new URL(entry.name).pathname.startsWith("/api/"))
        .map((entry) => ({ path: new URL(entry.name).pathname + new URL(entry.name).search, ms: Math.round(entry.responseEnd - entry.startTime) }));
      return {
        firstVisibleMs: Math.round(Math.min(...ends)),
        allVisibleMs: Math.round(allVisible),
        sharpMs: Math.round(sharpMs),
        visible: visible.length,
        imageKbUntilAllVisible: Math.round(images.reduce((sum, entry) => sum + entry.encodedBodySize, 0) / 1024),
        slowestApiMs: Math.max(0, ...api.map((entry) => entry.ms)),
        api,
      };
    });
    return { ...measured, probeMs };
  } finally {
    await browser.close();
  }
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const p90 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)]!;
};

const items = await seed(base, email);
if (items) await replaceImages(items);
const results: Run[] = [];
let stuckRuns = 0;
for (let i = 0; i < runs; i++) {
  // Зависший проход (видимые так и не показались) не обрывает замер: считается отдельно.
  const run = await measureOnce().catch((error: unknown) => {
    stuckRuns++;
    console.log(`${label} #${i + 1}: завис — ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    return null;
  });
  if (!run) continue;
  results.push(run);
  console.log(`${label} #${i + 1}: первая видимая ${run.firstVisibleMs} мс, все ${run.visible} видимых ${run.allVisibleMs} мс, резкие ${run.sharpMs} мс, запрос данных посреди ленты ${run.probeMs} мс, картинок до этого ${run.imageKbUntilAllVisible} КБ, самый долгий запрос данных ${run.slowestApiMs} мс`);
}
const summary = Object.fromEntries(
  (["firstVisibleMs", "allVisibleMs", "sharpMs", "probeMs", "imageKbUntilAllVisible", "slowestApiMs"] as const).map((field) => {
    const values = results.map((run) => run[field]);
    return [field, { median: median(values), p90: p90(values) }];
  }),
);
console.log(`${label}${stuckRuns ? ` (зависло ${stuckRuns})` : ""}: ${JSON.stringify(summary)}`);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, JSON.stringify({ label, network: NETWORK ?? "fast", warm: WARM, viewport: [viewWidth, viewHeight], summary, results }, null, 2));
