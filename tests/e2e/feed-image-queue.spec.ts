import { expect, test, type Page } from "@playwright/test";
import { feedPageSchema, type FeedItem } from "@shared/api/feed";
import { launchBody } from "../helpers/generations";

// Очередь картинок ленты (src/features/feed/image-queue.ts). На медленной сети браузер, получив сразу десятки картинок,
// делит линию между всеми: видимые приходят последними, а запросы данных стоят за картинками. Здесь картинки
// придерживаются: разом идут лишь несколько и только видимых карточек, данные проходят мимо, дальние ждут прокрутки.

/** Сколько картинок ленты грузится одновременно (IMAGE_LIMIT в FeedCard.tsx). */
const IMAGE_LIMIT = 3;
const WORKS = 32;

test.use({ viewport: { width: 1280, height: 720 } });

async function signInWithReadyWorks(page: Page): Promise<FeedItem[]> {
  const email = `feed-queue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
  for (let i = 0; i < WORKS / 4; i++) {
    const body = launchBody({ count: 4, aspect: i % 2 ? "3:4" : "1:1", prompt: `очередь ${i}` });
    expect((await page.request.post("/api/generations", { data: body })).status()).toBe(201);
  }
  let items: FeedItem[] = [];
  await expect
    .poll(async () => {
      items = feedPageSchema.parse(await (await page.request.get("/api/feed?tab=all")).json()).items;
      return items.filter((item) => item.status === "ready").length;
    }, { timeout: 20_000 })
    .toBe(WORKS);
  return items;
}

/** Чья это картинка: работа по адресу любого её размера. */
function ownerOf(items: FeedItem[]) {
  const owners = new Map<string, string>();
  for (const item of items) {
    for (const url of [item.thumbUrl, item.middleUrl, item.previewUrl]) if (url) owners.set(new URL(url, "http://x").pathname, item.id);
  }
  return (url: string) => owners.get(new URL(url).pathname);
}

const visibleWorkIds = (page: Page) =>
  page.locator("[data-result-id]").evaluateAll((cells) =>
    cells.filter((cell) => {
      const box = cell.getBoundingClientRect();
      return box.bottom > 0 && box.top < window.innerHeight;
    }).map((cell) => cell.getAttribute("data-result-id")!),
  );

test("лента: разом несколько картинок и только видимых, данные идут мимо очереди, дальние — после прокрутки", async ({ page }) => {
  const items = await signInWithReadyWorks(page);
  const owner = ownerOf(items);
  const requested: string[] = [];
  let held = 0;
  let maxHeld = 0;
  let releaseImages!: () => void;
  const imagesHeld = new Promise<void>((resolve) => (releaseImages = resolve));
  await page.route("**/files/**", async (route) => {
    requested.push(owner(route.request().url()) ?? route.request().url());
    held++;
    maxHeld = Math.max(maxHeld, held);
    await imagesHeld;
    held--;
    await route.continue();
  });

  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(WORKS);
  await expect.poll(() => requested.length).toBe(IMAGE_LIMIT);

  // Пока картинки стоят, запрос данных проходит: у браузера остаются свободные соединения.
  const status = await page.evaluate(() => fetch("/api/feed?tab=all").then((response) => response.status));
  expect(status).toBe(200);
  expect(maxHeld).toBe(IMAGE_LIMIT);

  // Первыми пошли картинки видимых карточек.
  const visible = await visibleWorkIds(page);
  expect(visible.length).toBeGreaterThan(IMAGE_LIMIT);
  for (const id of requested) expect(visible).toContain(id);

  releaseImages();
  const lastId = items.at(-1)!.id;
  const visibleLoaded = visible.map((id) => page.locator(`[data-result-id="${id}"] .card-media__img.is-loaded`));
  for (const image of visibleLoaded) await expect(image).toBeVisible();
  // Самая старая работа в конце ленты, далеко за экраном: её картинка ждёт прокрутки.
  expect(requested).not.toContain(lastId);
  await page.locator(`[data-result-id="${lastId}"]`).scrollIntoViewIfNeeded();
  await expect(page.locator(`[data-result-id="${lastId}"] .card-media__img`)).toHaveClass(/is-loaded/);

});

test("карточки без картинки (видео без кадра) в очередь не встают и остальные не держат", async ({ page }) => {
  const items = await signInWithReadyWorks(page);
  // Первые на экране работы приходят без адресов картинки — как видео, у которого ещё нет кадра.
  const bare = new Set(items.slice(0, IMAGE_LIMIT).map((item) => item.id));
  const strip = (feed: { items: FeedItem[] }) => {
    for (const item of feed.items) if (bare.has(item.id)) Object.assign(item, { thumbUrl: null, previewUrl: null, middleUrl: undefined });
  };
  await page.route(/\/api\/(bootstrap|feed)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    strip(body.feed ?? body);
    await route.fulfill({ response, json: body });
  });

  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(WORKS);
  const withImage = (await visibleWorkIds(page)).filter((id) => !bare.has(id));
  expect(withImage.length).toBeGreaterThan(0);
  for (const id of withImage) await expect(page.locator(`[data-result-id="${id}"] .card-media__img`)).toHaveClass(/is-loaded/);
});

test("скрытая лента, показанная снова без прокрутки и смены размера окна, догружает видимые картинки", async ({ page }) => {
  await signInWithReadyWorks(page);
  // Как при повторном ожидании данных: React прячет показанную ленту (display: none), затем показывает её снова.
  await page.route("/", async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace("</head>", '<style id="hide-feed">.feed { display: none !important; }</style></head>');
    await route.fulfill({ response, body: html });
  });
  await page.goto("/");
  await expect(page.locator(".feed")).toBeHidden();
  await expect(page.getByTestId("card-ready")).toHaveCount(WORKS);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator(".card-media__img[src]")).toHaveCount(0);
  await page.evaluate(() => document.getElementById("hide-feed")!.remove());
  const visible = await visibleWorkIds(page);
  expect(visible.length).toBeGreaterThan(0);
  for (const id of visible) await expect(page.locator(`[data-result-id="${id}"] .card-media__img`)).toHaveClass(/is-loaded/);
});
