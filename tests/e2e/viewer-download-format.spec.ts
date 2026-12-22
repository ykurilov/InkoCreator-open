import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Скачать PNG как есть или лёгким JPEG. Подделка провайдера рисует картинку без фона в PNG, как настоящие модели:
// у неё есть выбор формата и пометка, что фон в JPEG станет белым. Выбор помнится: дальше главная кнопка качает в нём.

async function transparentPng(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: "Значок груши", count: 1, background: "transparent" }) });
  expect(response.status(), await response.text()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

const settle = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));

test("компьютер: «Скачать PNG» и стрелка с выбором JPEG; выбор помнится", async ({ page }) => {
  const id = await transparentPng(page, "dl-format");
  await page.goto(`/r/${id}`);
  const viewer = page.getByTestId("viewer");

  const main = viewer.getByRole("link", { name: "Скачать PNG" });
  await expect(main).toHaveAttribute("href", `/api/results/${id}/download`);

  await viewer.getByRole("button", { name: "Формат скачивания" }).click();
  const menu = page.getByRole("menu", { name: "Формат скачивания" });
  await expect(menu.getByRole("menuitem", { name: /PNG/ })).toContainText("оригинал");
  const jpeg = menu.getByRole("menuitem", { name: /JPEG/ });
  await expect(jpeg).toContainText("фон станет белым");
  await settle(page);
  await page.screenshot({ path: "test-results/download-format-desktop.png" });

  const downloading = page.waitForEvent("download");
  await jpeg.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(new RegExp(`^inkocreator-\\d{4}-\\d{2}-\\d{2}-${id}\\.jpg$`));

  await expect(viewer.getByRole("link", { name: "Скачать JPEG" })).toHaveAttribute("href", `/api/results/${id}/download?format=jpeg`);
  await page.reload();
  await expect(page.getByTestId("viewer").getByRole("link", { name: "Скачать JPEG" })).toBeVisible();
});

test("телефон: значок качает в запомненном формате, другой — строкой в «Ещё» @phone-only @phone", async ({ page }) => {
  const id = await transparentPng(page, "dl-format-phone");
  await page.goto(`/r/${id}`);
  const viewer = page.getByTestId("viewer");
  await expect(viewer.getByRole("link", { name: "Скачать PNG" })).toHaveAttribute("href", `/api/results/${id}/download`);

  await viewer.getByTestId("viewer-more").click();
  const row = page.getByRole("link", { name: /Скачать JPEG/ });
  await expect(row).toContainText("фон станет белым");
  await settle(page);
  await page.screenshot({ path: "test-results/download-format-phone.png" });
  const downloading = page.waitForEvent("download");
  await row.click();
  expect((await downloading).suggestedFilename()).toMatch(/\.jpg$/);

  await page.goto(`/r/${id}`);
  await expect(page.getByTestId("viewer").getByRole("link", { name: "Скачать JPEG" })).toHaveAttribute("href", `/api/results/${id}/download?format=jpeg`);
});

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

test.describe("iPhone", () => {
  test.use({ userAgent: IPHONE_UA });

  test("«Сохранить JPEG» в «Ещё» открывает «Поделиться» с первого касания: файл готовится, пока шторка открыта @phone-only @phone", async ({ page }) => {
    // Окно «Поделиться» понарошку, строгое как в Safari: без свежего касания — «нужно касание».
    await page.addInitScript(() => {
      const shared: { name: string; type: string }[] = [];
      Object.assign(window, { __shared: shared });
      Object.defineProperty(navigator, "canShare", { configurable: true, value: (data: ShareData) => (data.files?.length ?? 0) > 0 });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: async (data: ShareData) => {
          if (!navigator.userActivation.isActive) throw new DOMException("нужно касание", "NotAllowedError");
          shared.push({ name: data.files![0]!.name, type: data.files![0]!.type });
        },
      });
    });
    // Медленная сеть для JPEG: загрузка после касания пережила бы его срок.
    await page.route(/\/download\?for=photos&format=jpeg$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await route.continue();
    });
    const id = await transparentPng(page, "dl-format-iphone");
    await page.goto(`/r/${id}`);

    const prepared = page.waitForResponse((response) => response.url().endsWith(`/api/results/${id}/download?for=photos&format=jpeg`), { timeout: 20_000 });
    await page.getByTestId("viewer").getByTestId("viewer-more").click();
    await prepared;
    await page.getByRole("button", { name: /Сохранить JPEG/ }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __shared: { type: string }[] }).__shared)).toEqual([
      { name: expect.stringMatching(new RegExp(`-${id}\\.jpg$`)), type: "image/jpeg" },
    ]);
    await expect(page.locator(".yk-toast__action")).toHaveCount(0);
  });
});
