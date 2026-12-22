import { expect, test } from "@playwright/test";
import { feedPageSchema } from "@shared/api/feed";
import { launchBody } from "../helpers/generations";

// Экран как у Mac: плотность 2, окно 1440. Колонке ленты около 300 точек нужна картинка около 600 px — браузер берёт
// средний размер 960, а не превью 1600. Вес картинок ленты сравнивается с тем, что грузилось бы превью.

test.use({ deviceScaleFactor: 2, viewport: { width: 1440, height: 900 } });

test("плотность 2, окно 1440: лента берёт средний размер, а не превью", async ({ page }) => {
  const email = `feed-middle-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
  for (let i = 0; i < 2; i++) {
    const body = launchBody({ count: 4, aspect: "1:1", prompt: "[fake-size:full] яблоко на столе" });
    expect((await page.request.post("/api/generations", { data: body })).status()).toBe(201);
  }
  const loaded = new Map<string, number>();
  page.on("response", async (response) => {
    if (!response.url().includes("/files/") || !response.ok()) return;
    loaded.set(new URL(response.url()).pathname, Number(response.headers()["content-length"] ?? 0));
  });
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(8, { timeout: 30_000 });
  await expect(page.locator(".card-media__img.is-loaded")).toHaveCount(8);

  const cellWidth = await page.locator(".feed-grid__cell").first().evaluate((cell) => cell.getBoundingClientRect().width);
  // Колонка шире миниатюры на этом экране (480 / 2) и уже среднего (960 / 2): нужен именно средний.
  expect(cellWidth).toBeGreaterThan(240);
  expect(cellWidth).toBeLessThanOrEqual(480);
  const shown = await page.locator("[data-result-id] .card-media__img").evaluateAll((all) => all.map((image) => (image as HTMLImageElement).currentSrc));
  for (const src of shown) expect(src, "средний размер").toMatch(/\/middle\//);

  // Вес: загруженные средние против превью тех же работ.
  const items = feedPageSchema.parse(await (await page.request.get("/api/feed?tab=all")).json()).items;
  let middleBytes = 0;
  let previewBytes = 0;
  for (const item of items) {
    middleBytes += loaded.get(new URL(item.middleUrl!, "http://x").pathname) ?? 0;
    previewBytes += (await (await page.request.get(item.previewUrl!)).body()).length;
  }
  expect(middleBytes).toBeGreaterThan(0);
  expect(middleBytes).toBeLessThan(previewBytes);
  console.log(`колонка ${Math.round(cellWidth)} точек; 8 картинок ленты: средние ${Math.round(middleBytes / 1024)} КБ, превью было бы ${Math.round(previewBytes / 1024)} КБ`);
});
