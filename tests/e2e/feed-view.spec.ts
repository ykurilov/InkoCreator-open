import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Меню «Вид»: квадраты или плитка, деление по дням, размер карточек; выбор помнится после перезагрузки.
// Правила колонок и дней — в tests/unit/feed-view; здесь — что меню и лента работают вместе.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signInWithResults(page: Page, launches: number) {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail("view"), balance: 1_000_000 } });
  for (let i = 0; i < launches; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: `вид ${i}` }) });
    expect(response.status()).toBe(201);
  }
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(launches * 4, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
}

const feed = (page: Page) => page.getByTestId("feed");
const menu = (page: Page) => page.getByTestId("view-menu");
const columns = (page: Page) => feed(page).getAttribute("data-columns").then(Number);
const isSquare = (page: Page) =>
  page.locator(".card-media").first().evaluate((el) => Math.abs(el.clientWidth - el.clientHeight) <= 1);

test("меню «Вид»: квадраты, деление по дням, размер карточек; выбор помнится", async ({ page }) => {
  await signInWithResults(page, 3);
  await expect(feed(page)).toHaveAttribute("data-layout", "masonry");
  const before = await columns(page);

  await page.getByTestId("view-menu-button").click();
  await expect(menu(page)).toBeVisible();
  await menu(page).getByRole("button", { name: "Квадраты" }).click();
  await expect(menu(page).getByRole("button", { name: "Квадраты" })).toHaveAttribute("aria-pressed", "true");
  await expect(feed(page)).toHaveAttribute("data-layout", "square");
  expect(await isSquare(page)).toBe(true);

  await menu(page).getByRole("switch", { name: "Разделить по датам" }).click();
  await expect(page.getByRole("heading", { name: "Сегодня" })).toBeVisible();

  // Крупнее карточки — меньше колонок.
  await menu(page).getByRole("slider", { name: "Размер карточек" }).fill("4");
  await expect.poll(() => columns(page)).toBe(before - 2);

  // Меню закрывается клавишей Escape и нажатием мимо.
  await page.keyboard.press("Escape");
  await expect(menu(page)).toBeHidden();
  await page.getByTestId("view-menu-button").click();
  await page.getByLabel("Промпт").click();
  await expect(menu(page)).toBeHidden();

  await page.reload();
  await expect(feed(page)).toHaveAttribute("data-layout", "square");
  await expect(page.getByRole("heading", { name: "Сегодня" })).toBeVisible();
  expect(await columns(page)).toBe(before - 2);
});

test("телефон: «Вид» — шторка, цели не меньше 44 px, без горизонтальной прокрутки @phone @phone-only", async ({ page }) => {
  await signInWithResults(page, 2);
  const button = page.getByTestId("view-menu-button");
  const box = (await button.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.width).toBeGreaterThanOrEqual(44);

  await button.click();
  const sheet = page.getByRole("dialog", { name: "Вид" });
  await expect(sheet).toBeVisible();
  for (const target of [
    sheet.getByRole("button", { name: "Квадраты" }),
    sheet.getByRole("button", { name: "Плитка" }),
    sheet.locator("label.view-menu__row"),
    sheet.getByRole("slider", { name: "Размер карточек" }),
  ]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await sheet.getByRole("button", { name: "Квадраты" }).click();
  await sheet.getByRole("slider", { name: "Размер карточек" }).fill("1");
  await expect.poll(() => columns(page)).toBe(3);
  await expect(feed(page)).toHaveAttribute("data-layout", "square");

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});
