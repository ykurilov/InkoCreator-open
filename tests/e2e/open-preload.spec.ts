import { expect, test, type Browser, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Открытие работы и разделов (шаг 2 ускорения): код просмотра и разделов готов заранее, подробности работы и данные «Помощи»
// берутся при наведении, фокусе или касании — через общий QueryClient, параллельно с кодом. Мышь, пролетевшая над лентой,
// ничего не грузит. Замер скорости — отдельной группой: pnpm test:e2e:speed (метка @speed), на медленной мобильной сети.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, email: string) {
  await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
}

async function createWorks(page: Page, launches: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < launches; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: `работа ${i}` }) });
    expect(response.status()).toBe(201);
    ids.push(...(await response.json()).results.map((r: { id: string }) => r.id));
  }
  return ids;
}

const cards = (page: Page) => page.locator(".feed-card");
const GENERATION_DETAILS = /\/api\/generations\/[0-9a-f-]{36}$/;

function watchRequests(page: Page) {
  const seen: string[] = [];
  page.on("request", (request) => seen.push(request.url()));
  return {
    detailsRequests: () => seen.filter((url) => GENERATION_DETAILS.test(new URL(url).pathname)),
    scriptRequests: () => seen.filter((url) => new URL(url).pathname.endsWith(".js")),
  };
}

/** Лента загружена, готовые карточки на месте, фоновая подготовка кода (простой) отработала. */
async function openFeed(page: Page, expectedCards: number) {
  await page.goto("/");
  await expect(cards(page)).toHaveCount(expectedCards, { timeout: 30_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  // Простой: код просмотра и общих разделов готовится после картинок первого экрана и не раньше секунды.
  await page.waitForTimeout(3_500);
}

test("наведение на карточку: подробности работы берутся заранее, а просмотр открывается без нового запроса", async ({ page }) => {
  await signIn(page, uniqueEmail("preload-work"));
  await createWorks(page, 2);
  await openFeed(page, 8);
  const requests = watchRequests(page);

  await cards(page).nth(3).locator("a").first().hover();
  await expect.poll(() => requests.detailsRequests().length).toBe(1);

  await cards(page).nth(3).locator("a").first().click();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await page.waitForTimeout(500);
  expect(requests.detailsRequests(), "подробности запрошены один раз — при наведении, не дважды").toHaveLength(1);
});

test("мышь пролетела над лентой — подробностей не грузится; касание — грузит сразу", async ({ page }) => {
  await signIn(page, uniqueEmail("preload-sweep"));
  await createWorks(page, 2);
  await openFeed(page, 8);
  const requests = watchRequests(page);

  // Быстро провести мышь по всем карточкам: ни на одной она не останавливается.
  for (let i = 0; i < 8; i++) {
    const box = (await cards(page).nth(i).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  }
  await page.mouse.move(2, 2);
  await page.waitForTimeout(400);
  expect(requests.detailsRequests(), "пролёт мыши ничего не грузит").toHaveLength(0);

  // Нажатие (касание) — сразу, без паузы наведения.
  const target = cards(page).nth(5).locator("a").first();
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(() => requests.detailsRequests().length).toBe(1);
  await page.mouse.up();
  await expect(page.getByTestId("viewer")).toBeVisible();
});

// ───────────────────────── Политика сети и касание ─────────────────────────

const HEAVY_CHUNK = /\/assets\/(viewer|settings)-[\w-]{8}\.js$/;

/** Какие тяжёлые куски (просмотр, настройки) страница запросила: в сборке они называются assets/viewer-<хэш>.js и settings-<хэш>.js. */
function watchHeavyChunks(page: Page) {
  const found: string[] = [];
  page.on("request", (request) => void (HEAVY_CHUNK.test(new URL(request.url()).pathname) && found.push(request.url())));
  return async () => found;
}

/** Браузер сообщает о сети (Chrome и Android): экономия трафика или медленная сеть. */
const pretendConnection = (page: Page, connection: { effectiveType: string; saveData: boolean }) =>
  page.addInitScript((value) => Object.defineProperty(navigator, "connection", { value, configurable: true }), connection);

test("экономия трафика: ничего не готовится ни в простое, ни по наведению; нажатие по-прежнему открывает работу", async ({ page }) => {
  await pretendConnection(page, { effectiveType: "4g", saveData: true });
  await signIn(page, uniqueEmail("preload-save-data"));
  await createWorks(page, 1);
  const heavy = watchHeavyChunks(page);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(4, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(4_000);
  const requests = watchRequests(page);
  expect(await heavy(), "в простое просмотр и настройки не грузились").toEqual([]);

  await cards(page).nth(1).locator("a").first().hover();
  await page.waitForTimeout(600);
  expect(requests.detailsRequests(), "наведение подробностей не просит").toHaveLength(0);
  expect(await heavy()).toEqual([]);

  await cards(page).nth(1).locator("a").first().click();
  await expect(page.getByTestId("viewer")).toBeVisible();
  expect((await heavy()).length, "просмотр открылся — код загружен по нажатию").toBeGreaterThan(0);
});

test("самая медленная сеть (2g): в простое не готовится, а по наведению — да", async ({ page }) => {
  await pretendConnection(page, { effectiveType: "2g", saveData: false });
  await signIn(page, uniqueEmail("preload-2g"));
  await createWorks(page, 1);
  const heavy = watchHeavyChunks(page);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(4, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(4_000);
  const requests = watchRequests(page);
  expect(await heavy(), "в простое просмотр и настройки не грузились").toEqual([]);

  await cards(page).nth(2).locator("a").first().hover();
  await expect.poll(() => requests.detailsRequests().length).toBe(1);
  await expect.poll(async () => (await heavy()).length).toBeGreaterThan(0);
});

test("сеть 3g (задержка 280 мс): код просмотра и настроек готовится в простое, до наведения", async ({ page }) => {
  await pretendConnection(page, { effectiveType: "3g", saveData: false });
  await signIn(page, uniqueEmail("preload-3g"));
  await createWorks(page, 1);
  const heavy = watchHeavyChunks(page);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(4, { timeout: 30_000 });
  await expect.poll(async () => (await heavy()).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
});

// Касание на телефоне: прокрутка ленты пальцем ничего не грузит, тап — грузит и открывает.
test("телефон: прокрутка пальцем подробностей не грузит, тап — грузит и открывает работу @phone-only @phone", async ({ page }) => {
  await signIn(page, uniqueEmail("preload-touch"));
  await createWorks(page, 2);
  await openFeed(page, 8);
  const requests = watchRequests(page);
  const cdp = await page.context().newCDPSession(page);

  const link = cards(page).nth(1).locator("a").first();
  await link.scrollIntoViewIfNeeded();
  const box = (await link.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", at: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: at }] });
  // Палец лёг на карточку и поехал вверх: это прокрутка, а не тап.
  await touch("touchStart", y);
  for (let step = 1; step <= 6; step++) {
    await touch("touchMove", y - step * 25);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(400);
  await touch("touchEnd", y - 150);
  await page.waitForTimeout(500);
  expect(requests.detailsRequests(), "прокрутка пальцем ничего не грузит").toHaveLength(0);

  await link.scrollIntoViewIfNeeded();
  await link.tap();
  await expect.poll(() => requests.detailsRequests().length).toBe(1);
  await expect(page.getByTestId("viewer")).toBeVisible();
});

// ───────────────────────── Замер скорости ─────────────────────────

/** Медленная мобильная сеть: около 280 мс на круг и около 2 Мбит/с. */
async function throttleLikeBali(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 280, downloadThroughput: 250_000, uploadThroughput: 250_000 });
}

declare global {
  interface Window {
    __clickAt: number;
    __whenShown: (selector: string, text?: string) => Promise<number>;
  }
}

/** В странице: время нажатия и ожидание появления элемента (после второго кадра). */
async function instrument(page: Page) {
  await page.evaluate(() => {
    document.addEventListener("click", () => (window.__clickAt = performance.now()), true);
    window.__whenShown = (selector, text) =>
      new Promise((resolve) => {
        const present = () => [...document.querySelectorAll(selector)].some((el) => el.checkVisibility() && (!text || el.textContent?.includes(text)));
        const poll = () => (present() ? requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))) : requestAnimationFrame(poll));
        poll();
      });
  });
}

type Open = { shownMs: number; dataReadyMs: number | null };

const countEntries = (page: Page, dataPath: RegExp) =>
  page.evaluate((source) => performance.getEntriesByType("resource").filter((item) => new RegExp(source).test(new URL(item.name).pathname)).length, dataPath.source);

/**
 * Нажать и измерить: сколько до показа и (если задан `data`) до готовности данных, считая от нажатия. `data.before` — сколько
 * запросов этих данных было до подготовки: запрос этого открытия — следующий за ними (при наведении он уходит раньше нажатия).
 */
async function clickAndMeasure(page: Page, click: () => Promise<void>, shown: { selector: string; text?: string }, data?: { path: RegExp; before: number }): Promise<Open> {
  const shownAt = page.evaluate(([selector, text]) => window.__whenShown(selector!, text), [shown.selector, shown.text] as const);
  await click();
  const [at, clickAt] = [await shownAt, await page.evaluate(() => window.__clickAt)];
  let dataReadyMs: number | null = null;
  if (data) {
    await page.waitForFunction(
      ([source, before]) => performance.getEntriesByType("resource").filter((item) => new RegExp(source as string).test(new URL(item.name).pathname)).length > (before as number),
      [data.path.source, data.before] as const,
      { timeout: 20_000 },
    );
    const end = await page.evaluate((source) => {
      const found = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((item) => new RegExp(source).test(new URL(item.name).pathname));
      return found.at(-1)!.responseEnd;
    }, data.path.source);
    dataReadyMs = Math.max(0, end - clickAt);
  }
  return { shownMs: at - clickAt, dataReadyMs };
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
const p90 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * 0.9) - 1)]!;

async function freshPage(browser: Browser, email: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, email);
  return { page, close: () => context.close() };
}

test("скорость открытия работы и разделов на медленной сети @speed", async ({ browser, page }) => {
  test.skip(!process.env.E2E_SPEED, "замер скорости — отдельной группой: pnpm test:e2e:speed");
  test.setTimeout(600_000);
  const email = uniqueEmail("preload-speed");
  await signIn(page, email);
  await createWorks(page, 5);
  const REPS = Number(process.env.SPEED_REPS ?? 8);
  const DWELL = 300;
  const samples: Record<string, Open[]> = {};
  const connections = new Set<string>();
  const add = (name: string, value: Open) => (samples[name] ??= []).push(value);
  const viewerShown = { selector: '[data-testid="viewer"]' };

  for (let rep = 0; rep < REPS; rep++) {
    const { page: p, close } = await freshPage(browser, email);
    // SPEED_THROTTLE_FIRST: медленная сеть с самого входа, как у человека с медленной сетью: что браузер сообщит о сети, то и решит подготовка.
    if (process.env.SPEED_THROTTLE_FIRST) await throttleLikeBali(p);
    await p.goto("/");
    await expect(cards(p)).toHaveCount(20, { timeout: 120_000 });
    if (!process.env.SPEED_THROTTLE_FIRST) await throttleLikeBali(p);
    // Читает ленту: простой отработал, подготовка кода (если она есть) завершилась на этой сети.
    await p.waitForTimeout(process.env.SPEED_THROTTLE_FIRST ? 12_000 : 6_000);
    connections.add(await p.evaluate(() => String((navigator as Navigator & { connection?: { effectiveType?: string } }).connection?.effectiveType)));
    await instrument(p);

    // Две работы подряд: в чётных повторах первая открывается с наведением, а вторая сразу; в нечётных — наоборот.
    // Первое открытие — с ещё не открывавшимся просмотром, второе — когда код уже открыт.
    const link = (n: number) => cards(p).nth(n).locator("a").first();
    const openWork = async (n: number, hover: boolean, label: string) => {
      const before = await countEntries(p, GENERATION_DETAILS);
      if (hover) {
        await link(n).hover();
        await p.waitForTimeout(DWELL);
      }
      add(label, await clickAndMeasure(p, () => link(n).click(), viewerShown, { path: GENERATION_DETAILS, before }));
      await p.getByTestId("viewer").getByRole("button", { name: "Закрыть" }).click();
      await expect(p.getByTestId("viewer")).toHaveCount(0);
      await p.mouse.move(2, 2);
    };
    const name = (order: string, hover: boolean) => `работа, ${order} открытие, ${hover ? "наведение 300 мс" : "сразу"}`;
    const firstHover = rep % 2 === 0;
    await openWork(2 + rep, firstHover, name("1-е", firstHover));
    await openWork(10 + rep, !firstHover, name("2-е", !firstHover));

    // Раздел: в чётных повторах «Настройки» с наведением, в нечётных — сразу.
    const settings = p.getByRole("link", { name: "Настройки" });
    const settingsHover = rep % 2 === 0;
    if (settingsHover) {
      await settings.hover();
      await p.waitForTimeout(DWELL);
    }
    add(`Настройки, ${settingsHover ? "наведение 300 мс" : "сразу"}`, await clickAndMeasure(p, () => settings.click(), { selector: "main h1", text: "Настройки" }));
    await close();
  }

  const lines = [
    `Сеть: 280 мс на круг, 2 Мбит/с${process.env.SPEED_THROTTLE_FIRST ? " с самого входа" : " после загрузки ленты"}; браузер назвал её: ${[...connections].join(", ")}. Миллисекунды от нажатия; «данные» — когда ответ сервера уже получен.`,
  ];
  for (const [name, list] of Object.entries(samples)) {
    if (list.length === 0) continue;
    const shown = list.map((item) => item.shownMs);
    const data = list.flatMap((item) => (item.dataReadyMs === null ? [] : [item.dataReadyMs]));
    lines.push(
      `${name} (n=${list.length}): показ медиана ${median(shown).toFixed(0)}, p90 ${p90(shown).toFixed(0)}` +
        (data.length ? `; данные медиана ${median(data).toFixed(0)}, p90 ${p90(data).toFixed(0)}` : ""),
    );
  }
  console.log(lines.join("\n"));
  await test.info().attach("скорость открытия", { body: lines.join("\n"), contentType: "text/plain" });
});
