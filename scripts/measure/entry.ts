// Замер входа в студию на медленной сети (около 280 мс на круг, около 2 Мбит/с): холодный вход до сетки, повторный
// вход до сетки, повторный вход при медленной базе (до сетки и до первого байта страницы). Каждый проход — новый браузер, Chrome for Testing без окна,
// экран 1920×992 с плотностью 2. Лента — 40 работ с картинками весом как на проде.
//
// Запуск рядом с сервером браузерных тестов (scripts/e2e-server.ts):
//   MEASURE_BASE=http://127.0.0.1:3210 MEASURE_RUNS=7 MEASURE_LABEL=после tsx scripts/measure/entry.ts
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { replaceImages, seed } from "./seed-feed.ts";

const base = process.env.MEASURE_BASE ?? "http://127.0.0.1:3210";
const runs = Number(process.env.MEASURE_RUNS ?? 7);
const label = process.env.MEASURE_LABEL ?? "замер";
const out = process.env.MEASURE_OUT ?? `tmp/measure-entry-${label}.json`;
const email = `measure-entry-${process.env.MEASURE_SERVER_RUN ?? "single"}@test.local`;
const SLOW = { offline: false, latency: 280, downloadThroughput: 2_000_000 / 8, uploadThroughput: 1_000_000 / 8 };
const viewport = { width: 1920, height: 992 };

/**
 * Когда в странице впервые появилась сетка: от начала перехода (performance.now). Строкой, а не функцией:
 * tsx оборачивает функции в __name(), которого в странице нет.
 */
const watchMilestones = `(() => {
  const marks = {};
  window.__marks = marks;
  const check = () => {
    if (marks.grid === undefined && document.querySelector("[data-testid=card-ready]")) marks.grid = performance.now();
  };
  new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true });
  window.__long = [];
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__long.push(Math.round(entry.startTime) + "+" + Math.round(entry.duration));
    }).observe({ type: "longtask", buffered: true });
  } catch {}
})();`;

async function login(context: BrowserContext) {
  const response = await context.request.post("/api/test/login", { data: { email, balance: 10_000_000 } });
  if (!response.ok()) throw new Error(`вход: ${response.status()}`);
}

async function slowPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", SLOW);
  return page;
}

async function markOf(page: Page, name: "grid"): Promise<number> {
  const handle = await page
    .waitForFunction((key) => (window as unknown as { __marks?: Record<string, number> }).__marks?.[key], name, { timeout: 120_000, polling: 50 })
    .catch(async (error: unknown) => {
      const panel = await page.evaluate(() => `${location.href} marks=${JSON.stringify((window as unknown as { __marks?: unknown }).__marks)} cards=${document.querySelectorAll("[data-testid=card-ready]").length} ${document.body.innerText.slice(0, 200)}`);
      await page.screenshot({ path: `tmp/entry-fail-${name}.png` }).catch(() => {});
      throw new Error(`${name} не дождались (${panel}): ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    });
  return Math.round((await handle.jsonValue()) as number);
}

const apiTimeline = (page: Page) =>
  page.evaluate(() =>
    (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
      .filter((entry) => /^\/(api|assets)\//.test(new URL(entry.name).pathname))
      .map((entry) => ({ path: new URL(entry.name).pathname + (entry.transferSize ? "" : "(кэш)"), start: Math.round(entry.startTime), end: Math.round(entry.responseEnd) })),
  );

type Run = {
  coldGridMs: number;
  repeatGridMs: number;
  repeatFirstByteMs: number;
  slowGridMs: number;
  slowFirstByteMs: number;
};

/** Медленный старт страницы (база, вход): cookie тестового сервера, server/index.ts → slowStartForTests. */
const SLOW_START_MS = Number(process.env.MEASURE_SLOW_START_MS ?? 1500);

/** От начала перехода до первого байта страницы. */
const firstByte = (page: Page) =>
  page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return Math.round(navigation!.responseStart);
  });

async function measureOnce(): Promise<Run> {
  const browser = await chromium.launch();
  try {
    // Холодный и повторный вход.
    const context = await browser.newContext({ baseURL: base, viewport, deviceScaleFactor: 2 });
    await login(context);
    await context.addInitScript(watchMilestones);
    const page = await slowPage(context);
    await page.goto("/", { waitUntil: "commit" });
    const coldGridMs = await markOf(page, "grid");
    await page.waitForLoadState("networkidle", { timeout: 240_000 }).catch(() => {});
    await page.goto("about:blank");
    await page.goto("/", { waitUntil: "commit" });
    const repeatGridMs = await markOf(page, "grid");
    const repeatFirstByteMs = await firstByte(page);
    if (process.env.MEASURE_TRACE) console.log("повторный:", (await apiTimeline(page)).map((e) => `${e.path} ${e.start}→${e.end}`).join(", "));
    // Повторный вход при медленной базе или входе.
    await page.waitForLoadState("networkidle", { timeout: 240_000 }).catch(() => {});
    await context.addCookies([{ name: "inko_test_slow_start", value: String(SLOW_START_MS), url: base }]);
    await page.goto("about:blank");
    await page.goto("/", { waitUntil: "commit" });
    const slowGridMs = await markOf(page, "grid");
    const slowFirstByteMs = await firstByte(page);
    await context.close();

    return { coldGridMs, repeatGridMs, repeatFirstByteMs, slowGridMs, slowFirstByteMs };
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
for (let i = 0; i < runs; i++) {
  const run = await measureOnce().catch((error: unknown) => {
    console.log(`${label} #${i + 1}: сбой — ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    return null;
  });
  if (!run) continue;
  results.push(run);
  console.log(
    `${label} #${i + 1}: холодный ${run.coldGridMs} мс, повторный ${run.repeatGridMs} мс (первый байт ${run.repeatFirstByteMs}), ` +
      `медленная база ${run.slowGridMs} мс (первый байт ${run.slowFirstByteMs})`,
  );
}
const summary = Object.fromEntries(
  (["coldGridMs", "repeatGridMs", "repeatFirstByteMs", "slowGridMs", "slowFirstByteMs"] as const).map((field) => {
    const values = results.map((run) => run[field]);
    return [field, { median: median(values), p90: p90(values) }];
  }),
);
console.log(`${label}: ${JSON.stringify(summary)}`);
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, JSON.stringify({ label, network: SLOW, summary, results }, null, 2));
