import { expect, test, type Page } from "@playwright/test";

// Ноутбучная ширина: кнопки параметров и число вариантов — в одной строке с «Создать»; кнопки, где значок сам
// показывает выбор (формат, фон, звук), — без слов, слово в подсказке и в имени кнопки.

async function signIn(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `icons-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
}

/** Ряд параметров не переносится: у всех его кнопок один верх, а число вариантов стоит рядом. */
async function expectSingleRow(page: Page) {
  const row = page.locator(".prompt-bar__params");
  // Ждём условия, а не мгновенный снимок: сразу после появления панели одна из кнопок может ещё не встать в ряд.
  await expect(async () => {
    const tops = await row.locator("> *").evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));
    expect(new Set(tops).size, `верх кнопок: ${tops.join(", ")}`).toBe(1);
  }).toPass({ timeout: 5_000 });
  await expect(page.getByTestId("variant-count")).toBeVisible();
}

test("ноутбук 1280: параметры картинки и видео — в одной строке, значки без слов, слово в подсказке", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);

  await expectSingleRow(page);

  // Фон: «С фоном» и «Без фона» выглядят по-разному.
  const background = page.getByRole("button", { name: /^Фон:/ });
  await expect(background).toHaveText("");
  const opaque = await background.innerHTML();
  await background.click();
  await page.getByRole("dialog", { name: "Фон" }).getByText("Без фона", { exact: true }).click();
  await expect(background).toHaveAccessibleName("Фон: Без фона");
  await expect(background).toHaveAttribute("data-tip", "Фон: Без фона");
  expect(await background.innerHTML()).not.toBe(opaque);
  await expectSingleRow(page);

  // Видео со звуком (Veo): значок звука меняется, слово — в подсказке.
  await page.getByRole("radio", { name: "Видео" }).click();
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Veo 3.1 Fast", { exact: true }).click();
  const sound = page.getByRole("button", { name: /^Звук:/ });
  await expect(sound).toHaveText("");
  await expect(sound).toHaveAttribute("data-tip", "Звук: Звук");
  const on = await sound.innerHTML();
  await sound.click();
  await expect(sound).toHaveAttribute("data-tip", "Звук: Без звука");
  expect(await sound.innerHTML()).not.toBe(on);
  await expectSingleRow(page);
});
