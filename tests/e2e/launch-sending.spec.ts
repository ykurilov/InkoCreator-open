import { expect, test, type Page } from "@playwright/test";

// Карточка «Отправляем»: видна, пока сервер не ответил на запуск. Ответ или событие ленты ставят настоящую карточку
// в ту же ячейку сетки (без дубля и пересоздания), отказ убирает её и оставляет черновик.

async function login(page: Page, name: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${name}-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("balance")).toBeVisible();
}

/** Сколько ячеек сетки было на экране одновременно — за всё время с этого вызова. */
async function watchMaxCells(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { maxCells: number };
    w.maxCells = 0;
    new MutationObserver(() => {
      w.maxCells = Math.max(w.maxCells, document.querySelectorAll(".feed-grid__cell").length);
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { maxCells: number }).maxCells);
}

/** Пометить нынешние ячейки: пересозданная ячейка пометку теряет. */
const markCells = (page: Page) => page.evaluate(() => document.querySelectorAll<HTMLElement>(".feed-grid__cell").forEach((cell) => (cell.dataset.mark = "1")));

test("«Отправляем» сразу; ответ — настоящие карточки в тех же ячейках; отказ — карточка уходит, черновик цел", async ({ page }) => {
  await login(page, "sending");
  const prompt = page.getByLabel("Промпт");
  await prompt.fill("Маяк в тумане [fake:slow]");
  const run = page.getByTestId("run-button");

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let refuse = false;
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (refuse) {
      return route.fulfill({ status: 402, contentType: "application/json", body: JSON.stringify({ error: "insufficient_credits", message: "Не хватает кредитов" }) });
    }
    await held;
    await route.continue();
  });

  const maxCells = await watchMaxCells(page);
  await run.click();
  await expect(page.getByTestId("card-sending")).toHaveCount(2);
  await expect(page.getByTestId("card-sending").first()).toContainText("Отправляем");
  await markCells(page);
  release();
  await expect(page.getByTestId("card-pending")).toHaveCount(2);
  await expect(page.getByTestId("card-sending")).toHaveCount(0);
  await expect(page.locator(".feed-grid__cell[data-mark]")).toHaveCount(2);
  expect(await maxCells()).toBe(2);

  // Отказ сервера: «Отправляем» уходит, причина — тостом, черновик на месте.
  refuse = true;
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByText("Не хватает кредитов на эту генерацию")).toBeVisible();
  await expect(page.getByTestId("card-sending")).toHaveCount(0);
  await expect(page.locator(".feed-grid__cell")).toHaveCount(2);
  await expect(prompt).toHaveText("Маяк в тумане [fake:slow]");
});

test("событие ленты обогнало ответ на запуск: дубля нет, ячейка та же", async ({ page }) => {
  await login(page, "sending-early");
  await page.getByLabel("Промпт").fill("Лодка на закате [fake:slow]");

  let sent!: () => void;
  const reachedServer = new Promise<void>((resolve) => (sent = resolve));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    // Запрос дошёл до сервера (работа создана, событие ушло), а ответ придерживаем.
    const response = await route.fetch();
    sent();
    await held;
    await route.fulfill({ response });
  });

  const maxCells = await watchMaxCells(page);
  await page.getByTestId("run-button").click();
  await expect(page.getByTestId("card-sending").first()).toBeVisible();
  await markCells(page);
  await reachedServer;
  await expect(page.getByTestId("card-pending")).toHaveCount(2);
  await expect(page.getByTestId("card-sending")).toHaveCount(0);
  release();
  await page.waitForResponse((response) => response.url().endsWith("/api/generations") && response.request().method() === "POST");
  await expect(page.getByTestId("card-pending")).toHaveCount(2);
  await expect(page.locator(".feed-grid__cell[data-mark]")).toHaveCount(2);
  expect(await maxCells()).toBe(2);
});
