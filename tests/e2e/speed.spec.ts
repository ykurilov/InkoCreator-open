import { expect, test, type Page } from "@playwright/test";
import { launchBody, videoLaunchBody } from "../helpers/generations";

// Скорость на глаз (FR-027, SC-006): стартовый ответ приходит в самой странице, без второго запроса, пятна нужной формы сразу,
// при загрузке ленты ничего не прыгает, первый кусок кода лёгкий и сжатый, админка не грузится, картинки при
// повторном открытии берутся из кэша; лента с видео не качает ни клипа до наведения, наведение играет быстрее
// секунды, просмотр играет недокачанный файл. Отдельная группа замеров: гонять после правок, влияющих на скорость.

/**
 * Предел первого куска кода (сжатый). Замер InkoCreator 2026-12-21: 130 КБ — React DOM 63, значки 8, TanStack Query 3, остальное — само
 * приложение. Было 161: из первого куска вынесены zod (−25 КБ) и таблицы каталога, апскейлеров и цен (−4 КБ), форма входа. До 120 КБ
 * (замер до своего входа и каталога) дальше без выноса режима видео и вложений из панели промпта не сойтись.
 */
const ENTRY_JS_BUDGET = 135_000;

async function signInWithReadyResults(page: Page, count: number) {
  const email = `speed-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
  const aspects = ["1:1", "9:16", "16:9", "3:4"] as const;
  for (let i = 0; i < count; i++) {
    const response = await page.request.post("/api/generations", {
      data: launchBody({ count: 1, prompt: `скорость ${i}`, aspect: aspects[i % aspects.length] }),
    });
    expect(response.status()).toBe(201);
  }
  await expect
    .poll(async () => {
      const body = (await (await page.request.get("/api/bootstrap")).json()) as { feed: { items: { status: string }[] } };
      return body.feed.items.filter((item) => item.status === "ready").length;
    }, { timeout: 15_000 })
    .toBe(count);
}

/** Сдвиги вёрстки с самого начала загрузки страницы. */
async function watchLayoutShifts(page: Page) {
  await page.addInitScript(() => {
    const store: number[] = [];
    (window as unknown as { __shifts: number[] }).__shifts = store;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
        if (!entry.hadRecentInput) store.push(entry.value);
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}
const layoutShift = (page: Page) =>
  page.evaluate(() => (window as unknown as { __shifts: number[] }).__shifts.reduce((sum, v) => sum + v, 0));

test("старт: стартовый ответ в самой странице, без запроса; пятна сразу нужной формы, ничего не прыгает @phone", async ({ page }) => {
  await signInWithReadyResults(page, 8);
  await watchLayoutShifts(page);

  const bootstrapRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/bootstrap") bootstrapRequests.push(request.url());
  });
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (/preload/i.test(message.text())) warnings.push(message.text());
  });
  // Картинки придерживаем: до них на месте карточек должны стоять пятна.
  let releaseImages!: () => void;
  const imagesHeld = new Promise<void>((resolve) => (releaseImages = resolve));
  await page.route("**/files/**", async (route) => {
    await imagesHeld;
    await route.continue();
  });

  const pageResponse = await page.goto("/");
  // Страница личная: ни браузер, ни прокси её не хранят — после выхода или смены аккаунта чужое не покажется.
  expect(pageResponse!.headers()["cache-control"]).toBe("private, no-store");
  const cards = page.getByTestId("card-ready");
  await expect(cards).toHaveCount(8);

  // Пятна: у каждой карточки фон из thumbhash и пропорции результата ещё до картинки.
  const media = await cards.locator(".card-media").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { background: getComputedStyle(node).backgroundImage, ratio: box.width / box.height };
    }),
  );
  for (const card of media) expect(card.background).toContain("data:image/png");
  const ratios = media.map((card) => Number(card.ratio.toFixed(2)));
  expect(ratios).toEqual(expect.arrayContaining([0.56, 0.75, 1, 1.78]));

  releaseImages();
  await expect.poll(() => cards.locator("img.is-loaded").count()).toBe(8);
  expect(await layoutShift(page)).toBeLessThan(0.01);

  // Стартовый ответ — в странице: отдельного запроса нет (и неиспользованной предзагрузки — тоже).
  expect(bootstrapRequests).toEqual([]);
  expect(warnings).toEqual([]);
});

test("медленная база или вход: начало страницы сразу, сетка — как только база ответила, старт один", async ({ page, baseURL }) => {
  const email = `speed-slow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email } });
  // Браузер, где уже были: метка браузера стоит (её ставит стартовый ответ).
  expect((await page.request.get("/api/bootstrap")).ok()).toBe(true);
  // База отвечает за 4 с — и старту страницы, и своему старту /api/bootstrap: server/index.ts, slowStartForTests.
  const slowMs = 4_000;
  await page.context().addCookies([{ name: "inko_test_slow_start", value: String(slowMs), url: baseURL! }]);
  const bootstrapRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/bootstrap") bootstrapRequests.push(request.url());
  });

  await page.goto("/", { waitUntil: "commit" });
  await expect(page.getByTestId("feed-empty")).toBeVisible({ timeout: 15_000 });
  // Сетка — вскоре после ответа базы: клиент не начинает второй старт после срока страницы, а забирает её отложенный.
  expect(await page.evaluate(() => performance.now())).toBeLessThan(slowMs + 1_500);
  // До первого байта страницы — не дольше, чем у статичной страницы: старт её не держит.
  const firstByteMs = await page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return navigation!.responseStart - navigation!.requestStart;
  });
  expect(firstByteMs).toBeLessThan(500);
  expect(bootstrapRequests).toHaveLength(1);
  expect(new URL(bootstrapRequests[0]!).searchParams.get("start")).toBeTruthy();
});

test("гость: страница без данных, стартовый запрос из предзагрузки идёт параллельно с кодом, ответ 401 — форма входа", async ({ page }) => {
  // Со своим входом по cookie вошедшему стартовый ответ всегда в странице. Запасной путь с предзагрузкой остался у гостя.
  const bootstrapRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/bootstrap") bootstrapRequests.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  expect(bootstrapRequests).toHaveLength(1);
  const timing = await page.evaluate(() => {
    const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const bootstrap = entries.find((entry) => entry.name.endsWith("/api/bootstrap"))!;
    const entry = entries.find((e) => /\/assets\/main-[^/]+\.js$/.test(e.name))!;
    return { bootstrapStart: bootstrap.startTime, entryEnd: entry.responseEnd };
  });
  expect(timing.bootstrapStart).toBeLessThan(timing.entryEnd);
});

test("код: первый кусок сжат и лёгкий, админка не грузится, картинки при повторном открытии — из кэша", async ({ page }) => {
  await signInWithReadyResults(page, 4);
  await page.goto("/");
  await expect(page.getByTestId("card-ready").locator("img.is-loaded")).toHaveCount(4);

  const scripts = await page.evaluate(() =>
    (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
      .filter((entry) => entry.name.includes("/assets/") && entry.name.endsWith(".js"))
      .map((entry) => ({ name: new URL(entry.name).pathname, transfer: entry.transferSize, body: entry.encodedBodySize, decoded: entry.decodedBodySize })),
  );
  const entry = scripts.find((script) => /\/assets\/main-[^/]+\.js$/.test(script.name))!;
  expect(entry.body, "первый кусок кода приходит сжатым").toBeLessThan(entry.decoded);
  expect(entry.body).toBeLessThan(ENTRY_JS_BUDGET);
  expect(scripts.some((script) => /admin/i.test(script.name)), "кусок админки не грузится на старте").toBe(false);

  // Повторное открытие: код и картинки берутся из кэша браузера, по сети не идут.
  // Куски кода, догружаемые после первых карточек, должны успеть лечь в кэш.
  await page.waitForLoadState("networkidle");
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page.getByTestId("card-ready").locator("img.is-loaded")).toHaveCount(4);
  const reused = await page.evaluate(() =>
    (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
      .filter((entry) => /\/(files|assets)\//.test(entry.name))
      .map((entry) => ({ name: new URL(entry.name).pathname, transfer: entry.transferSize })),
  );
  expect(reused.filter((item) => item.transfer > 0).map((item) => item.name)).toEqual([]);
});

const VIDEO_COUNT = 30;
const H264 = 'video/mp4; codecs="avc1.42E01E"';
const H264_AAC = 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"';
/** HTMLMediaElement.HAVE_CURRENT_DATA: есть кадр текущего места. */
const HTMLMediaElement_HAVE_CURRENT_DATA = 2;

async function signInWithReadyVideos(page: Page, label: string, count: number) {
  const email = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
  const ids: string[] = [];
  for (let left = count; left > 0; left -= 4) {
    const response = await page.request.post("/api/generations", {
      data: videoLaunchBody({ count: Math.min(4, left), prompt: `ролик ${left}` }),
    });
    expect(response.status()).toBe(201);
    ids.push(...((await response.json()) as { results: { id: string }[] }).results.map((result) => result.id));
  }
  await expect
    .poll(async () => {
      const body = (await (await page.request.get("/api/feed")).json()) as { items: { status: string }[] };
      return body.items.filter((item) => item.status === "ready").length;
    }, { timeout: 90_000 })
    .toBe(count);
  return ids;
}

test("видео: 30 роликов в ленте — ни клипа до наведения, наведение играет быстрее секунды", async ({ page }) => {
  test.setTimeout(150_000);
  await signInWithReadyVideos(page, "speed-video", VIDEO_COUNT);

  const mediaRequests: string[] = [];
  page.on("request", (request) => {
    if (/\.mp4$/i.test(new URL(request.url()).pathname) || request.resourceType() === "media") mediaRequests.push(request.url());
  });
  await page.goto("/");
  const cards = page.getByTestId("card-ready");
  await expect(cards).toHaveCount(VIDEO_COUNT);
  await page.waitForLoadState("networkidle");
  expect(mediaRequests, "до наведения ни клипа, ни mp4").toEqual([]);
  await expect(page.locator("video")).toHaveCount(0);

  const canPlay = await page.evaluate((type) => document.createElement("video").canPlayType(type) !== "", H264);
  test.skip(!canPlay, "нет декодера H.264: проигрывание проверяется там, где он есть");

  // Наведение → клип играет. Время меряется в самой странице: от входа указателя до события playing.
  const card = cards.first();
  await card.evaluate((node) => {
    const store = window as unknown as { __hoverAt?: number };
    node.addEventListener("pointerenter", () => (store.__hoverAt ??= performance.now()), { capture: true });
  });
  await card.hover();
  const hoverToPlay = await card.locator("video").evaluate(
    (video: HTMLVideoElement) =>
      new Promise<number>((resolve) => {
        const done = () => resolve(performance.now() - (window as unknown as { __hoverAt: number }).__hoverAt);
        if (!video.paused && video.readyState >= 3) done();
        else video.addEventListener("playing", done, { once: true });
      }),
  );
  expect(hoverToPlay, "наведение играет быстрее секунды").toBeLessThan(1_000);
  expect(mediaRequests.length).toBeGreaterThan(0);
  expect(mediaRequests.every((url) => /\/clip\//.test(new URL(url).pathname)), "при наведении — только клип").toBe(true);
});

// Оригинал (H.264 + AAC) играет WebKit, обычный Chromium из Playwright — нет. Сеть «стоит» на середине файла:
// WebKit на двухсекундном ролике без движения сети не начинает играть даже с 85 % буфера (ждёт запас), поэтому
// проверяется то, что от нас зависит: по началу файла уже есть длительность и первый кадр, хвост не нужен.
test("просмотр видео: по началу файла есть длительность и кадр, хвост не нужен, после него играет @webkit-only", async ({ page, browserName }) => {
  const [videoId] = await signInWithReadyVideos(page, "speed-viewer", 1);

  // Диапазоны отдаются честно, но не дальше середины файла; запросы хвоста придерживаются.
  let file: Buffer | undefined;
  let tailOpen = false;
  const heldTails: (() => Promise<void>)[] = [];
  await page.route(/\/files\/u\/[^?]+\/video\//, async (route) => {
    const { range, ...headers } = route.request().headers();
    file ??= await (await route.fetch({ headers })).body();
    const whole = file;
    const half = Math.floor(whole.length / 2);
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "bytes=0-") ?? [];
    const start = Number(from);
    const serve = (limit: number) => {
      const end = Math.min(to ? Number(to) : whole.length - 1, limit - 1);
      return route.fulfill({
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${whole.length}`,
          "content-length": String(end - start + 1),
        },
        body: whole.subarray(start, end + 1),
      });
    };
    if (tailOpen) return serve(whole.length);
    if (start >= half) heldTails.push(() => serve(whole.length));
    else await serve(half);
  });
  await page.goto(`/r/${videoId}`);
  const player = page.getByTestId("viewer-video");
  await expect(player).toBeVisible();
  const playable = await player.evaluate((el: HTMLVideoElement, type) => el.canPlayType(type) !== "", H264_AAC);
  test.skip(!playable, `${browserName}: нет декодера H.264 + AAC`);

  const state = () =>
    player.evaluate((el: HTMLVideoElement) => ({
      readyState: el.readyState,
      duration: el.duration,
      bufferedEnd: el.buffered.length > 0 ? el.buffered.end(el.buffered.length - 1) : 0,
    }));
  await expect.poll(async () => (await state()).readyState, { timeout: 10_000 }).toBeGreaterThanOrEqual(HTMLMediaElement_HAVE_CURRENT_DATA);
  const early = await state();
  expect(early.duration).toBeGreaterThan(1);
  expect(early.bufferedEnd, "файл ещё не скачан целиком").toBeLessThan(early.duration);
  expect(heldTails.length, "хвост браузер запросил, но не получил").toBeGreaterThan(0);

  tailOpen = true;
  await Promise.all(heldTails.splice(0).map((release) => release()));
  // Как нажатие «Играть»: автозапуск со звуком браузер может не пустить.
  await player.evaluate((el: HTMLVideoElement) => void el.play().catch(() => undefined));
  await expect.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 10_000 }).toBeGreaterThan(0);
});
