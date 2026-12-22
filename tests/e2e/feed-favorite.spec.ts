import { expect, test } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Сердечко на карточке: навести, поставить, оно видно без наведения, работа во вкладке «Избранное», снять.
// Откат при ошибке — в tests/unit/viewer-actions.

const PROMPT = "Лиса в осеннем лесу, акварель";

test("сердечко на карточке: поставить, видно без наведения, во вкладке «Избранное», снять", async ({ page }) => {
  const unique = `fav-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: PROMPT, count: 1 }) });
  expect(response.status()).toBe(201);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  const card = page.locator(".feed-card").filter({ has: page.getByRole("link", { name: `Открыть: ${PROMPT}` }) });
  const heart = card.getByTestId("card-favorite");
  await expect(heart).toHaveCSS("opacity", "0");
  await card.hover();
  await expect(heart).toHaveCSS("opacity", "1");
  const [cardBox, heartBox] = [(await card.boundingBox())!, (await heart.boundingBox())!];
  expect(heartBox.x - cardBox.x).toBeLessThan(16);
  expect(heartBox.y - cardBox.y).toBeLessThan(16);

  await heart.click();
  await expect(heart).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/\/$/);

  // Закрашенное сердечко видно и без наведения.
  await page.mouse.move(0, 0);
  await expect(heart).toHaveCSS("opacity", "1");
  await card.screenshot({ path: "test-results/feed-favorite-card.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await card.screenshot({ path: "test-results/feed-favorite-card-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  await page.getByRole("tab", { name: /Избранное/ }).click();
  await expect(page.getByRole("link", { name: `Открыть: ${PROMPT}` })).toBeVisible();

  // Снять: карточка уходит из «Избранного».
  await page.getByTestId("card-favorite").click();
  await expect(page.getByTestId("card-ready")).toHaveCount(0);
});
