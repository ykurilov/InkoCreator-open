import { devices, expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Сквозной сценарий этапа на подделке провайдера: вход → генерация → лента → просмотр → скачать → избранное.
// Части по отдельности проверяют generation, viewer, feed; здесь — что они работают вместе. Снимки светлой и
// тёмной темы ленты и просмотра — в test-results/journey-*.png. WebKit — только то, в чём браузеры различаются.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
const PROMPT = "Бумажный кораблик в весенней луже, акварель";

async function shootBothThemes(page: Page, name: string) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Цвета меняются плавно: снимать, когда переходы закончились.
    await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length)).toBe(0);
    await page.screenshot({ path: `test-results/journey-${name}-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test("путь пользователя: вход, генерация, лента, просмотр, скачивание, избранное", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail("journey"), balance: 10_000 } });
  await page.goto("/");
  const balance = page.getByTestId("balance");
  await expect(balance).toBeVisible();
  await expect(page.getByText("Здесь пока ничего нет")).toBeVisible();

  // Генерация из панели: сразу карточки «в работе», потом картинки — без перезагрузки.
  await page.getByLabel("Промпт").fill(PROMPT);
  const run = page.getByTestId("run-button");
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByTestId("card-pending").first()).toBeVisible();
  const ready = page.getByTestId("card-ready");
  await expect(ready.first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  const count = await ready.count();
  expect(count).toBeGreaterThan(0);
  await expect(ready.locator("img.is-loaded")).toHaveCount(count);
  await shootBothThemes(page, "feed");

  // Просмотр: картинка, тот же промпт, скачивание оригинала, избранное.
  await ready.first().click();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("viewer-prompt")).toHaveText(PROMPT);
  await shootBothThemes(page, "viewer");

  const downloading = page.waitForEvent("download");
  await expect(page.getByRole("link", { name: "Скачать WEBP", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Скачать WEBP" }).click();
  expect((await downloading).suggestedFilename()).toMatch(/^inkocreator-\d{4}-\d{2}-\d{2}-[0-9a-f-]{36}\.webp$/);

  await page.getByTestId("viewer-favorite").click();
  await expect(page.getByTestId("viewer-favorite")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Закрыть" }).click();

  // Избранное в ленте: ровно эта картинка.
  await page.getByRole("tab", { name: "Избранное" }).click();
  await expect(ready).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Избранное" })).toContainText("1");
});

const VIDEO_PROMPT = "Кораблик отплывает от края лужи";

async function choose(page: Page, param: "Модель" | "Длительность" | "Разрешение", value: string) {
  await page.getByRole("button", { name: new RegExp(`^${param}:`) }).click();
  const dialog = page.getByRole("dialog", { name: param });
  // В окне модели строка может быть и в «Моих моделях», и во «Всех моделях».
  await (param === "Модель" ? dialog.getByRole("region", { name: "Все модели" }) : dialog).getByText(value, { exact: true }).click();
}

// Видео целиком: ролик из панели → в ленте играет по наведению → просмотр, скачивание mp4, избранное, вкладка
// «Видео». Кадры из картинок — в frames.spec (картинки подделки 128 px видеомодели не берут). Воспроизведение
// оригинала в просмотре — в speed.spec (WebKit): Chromium из Playwright не играет звук AAC.
test("путь пользователя: видео из панели, наведение в ленте, просмотр, скачивание, избранное", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail("journey-video"), balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("balance")).toBeVisible();

  // Видео из панели: тип «Видео», модель, разрешение, длительность.
  const run = page.getByTestId("run-button");
  const ready = page.getByTestId("card-ready");
  await page.getByRole("radio", { name: "Видео" }).click();
  await choose(page, "Модель", "MiniMax H3");
  await choose(page, "Разрешение", "480p");
  await choose(page, "Длительность", "5 с");
  await page.getByLabel("Промпт").fill(VIDEO_PROMPT);
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByTestId("card-pending")).not.toHaveCount(0);
  const videoCards = ready.filter({ has: page.getByTestId("card-duration") });
  await expect(page.getByTestId("card-pending")).toHaveCount(0, { timeout: 30_000 });
  const videoCount = await videoCards.count();
  expect(videoCount).toBeGreaterThan(0);

  // Наведение: клип без звука играет поверх постера.
  const card = videoCards.first();
  await card.hover();
  await expect.poll(() => card.locator("video").evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0)).toBe(true);
  await shootBothThemes(page, "feed-video");

  // Просмотр: плеер с оригиналом, тот же промпт, скачивание mp4, избранное.
  await card.click();
  await expect(page.getByTestId("viewer-video")).toHaveAttribute("src", /\/video\/.+\.mp4/);
  await expect(page.getByTestId("viewer-prompt")).toHaveText(VIDEO_PROMPT);
  await expect(page.getByTestId("viewer-duration")).toHaveText(/^\d+ с$/);
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Скачать" }).click();
  expect((await downloading).suggestedFilename()).toMatch(/^inkocreator-\d{4}-\d{2}-\d{2}-[0-9a-f-]{36}\.mp4$/);
  await page.getByTestId("viewer-favorite").click();
  await expect(page.getByTestId("viewer-favorite")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Закрыть" }).click();

  // Вкладки: в «Видео» только ролики, в «Избранном» — этот один.
  await page.getByRole("tab", { name: "Видео" }).click();
  await expect(ready).toHaveCount(videoCount);
  await expect(page.getByTestId("card-duration")).toHaveCount(videoCount);
  await page.getByRole("tab", { name: "Избранное" }).click();
  await expect(ready).toHaveCount(1);
  await expect(page.getByTestId("card-duration")).toHaveCount(1);
});

/**
 * Чем браузеры различаются: буфер обмена и «Сохранить» через окно «Поделиться» — в WebKit в виде iPhone.
 * Свайп здесь не проверить: WebKit в Playwright не даёт создать касание (new Touch — Illegal constructor).
 * Он проверен на телефоне в Chromium (viewer.spec.ts).
 */
test.describe("WebKit", () => {
  const { defaultBrowserType: _browser, ...iPhone } = devices["iPhone 13"];
  test.use(iPhone);

  test("WebKit: копирование промпта и «Сохранить» @webkit @webkit-only", async ({ page }) => {
    await page.request.post("/api/test/login", { data: { email: uniqueEmail("journey-webkit"), balance: 10_000 } });
    expect((await page.request.post("/api/generations", { data: launchBody({ prompt: PROMPT, count: 1 }) })).status()).toBe(201);
    await page.goto("/");
    await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
    await page.getByTestId("card-ready").click();
    await expect(page.getByTestId("viewer-image")).toBeVisible();

    // Копирование: в Safari нет разрешения clipboard-read, поэтому смотрим, что ушло в writeText.
    await page.evaluate(() => {
      const copied: string[] = ((window as unknown as { __copied: string[] }).__copied = []);
      navigator.clipboard.writeText = async (text: string) => void copied.push(text);
    });
    // На телефоне промпт — в шторке «Подробнее»; Escape закрывает шторку, а просмотр остаётся.
    await page.getByRole("button", { name: "Подробнее" }).click();
    await expect(page.getByTestId("viewer-prompt")).toHaveText(PROMPT);
    await page.getByRole("button", { name: "Скопировать промпт" }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual([PROMPT]);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("viewer-details-sheet")).toHaveCount(0);
    await expect(page.getByTestId("viewer")).toBeVisible();

    // На iPhone «Сохранить» отдаёт файл окну «Поделиться» (оттуда — в «Фото»); окна в Playwright нет — смотрим, что ему ушло.
    // WEBP подделки провайдера приходит PNG. Подробно — viewer-save.spec.ts.
    await page.evaluate(() => {
      const shared: { name: string; type: string }[] = ((window as unknown as { __shared: typeof shared }).__shared = []);
      Object.defineProperty(navigator, "canShare", { configurable: true, value: (data: ShareData) => (data.files?.length ?? 0) > 0 });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: async (data: ShareData) => void shared.push({ name: data.files![0]!.name, type: data.files![0]!.type }),
      });
    });
    await expect(page.getByRole("link", { name: "Скачать" })).toHaveCount(0);
    await page.getByRole("button", { name: "Сохранить PNG", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __shared: unknown[] }).__shared)).toEqual([
      { name: expect.stringMatching(/^inkocreator-.+\.png$/), type: "image/png" },
    ]);
  });
});
