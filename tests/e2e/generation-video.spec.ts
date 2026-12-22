import { expect, test, type Page } from "@playwright/test";

// V4: генерация видео на подделке провайдера. Карточка «в работе» со счётчиком сразу, монетка уменьшилась
// на показанную цену, панель свободна — тем временем запускаются картинки; видео само встаёт на место карточки
// со значком длительности; ошибка — с причиной и возвратом. Деньги, сроки и поздний приход — в интеграционных.

const START_BALANCE = 100_000;

async function balance(page: Page): Promise<number> {
  const label = await page.getByTestId("balance").getAttribute("aria-label");
  return Number(label!.replace(/\D/g, ""));
}

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

async function chooseModel(page: Page, name: string) {
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText(name, { exact: true }).click();
}

async function choose(page: Page, param: "Длительность" | "Разрешение", value: string) {
  await page.getByRole("button", { name: new RegExp(`^${param}:`) }).click();
  await page.getByRole("dialog", { name: param }).getByText(value, { exact: true }).click();
}

test("видео: карточка со счётчиком сразу, картинки тем временем, готовое видео со значком длительности, ошибка с возвратом", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `video-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await expect(page.getByTestId("balance")).toBeVisible();

  const prompt = page.getByLabel("Промпт");
  const run = page.getByTestId("run-button");
  await page.getByRole("radio", { name: "Видео" }).click();
  await chooseModel(page, "MiniMax H3");
  await choose(page, "Разрешение", "480p");
  await choose(page, "Длительность", "5 с");
  await prompt.fill("Волна разбивается о маяк [fake:slow]");
  const videoCost = await runCost(page);
  expect(videoCost).toBeGreaterThan(0);

  // Запуск: карточка «в работе» с видео-значком сразу, счётчик идёт, монетка уменьшилась на цену с кнопки.
  await run.click();
  const pending = page.getByTestId("card-pending");
  await expect(pending).toHaveCount(1);
  await expect(pending.getByLabel("Видео")).toBeVisible();
  await expect.poll(() => balance(page)).toBe(START_BALANCE - videoCost);
  const elapsed = pending.getByTestId("pending-elapsed");
  const firstTick = await elapsed.innerText();
  await expect.poll(() => elapsed.innerText()).not.toBe(firstTick);

  // Карточку «в работе» открывают: модель и промпт видны до готовности.
  await pending.click();
  await expect(page.getByTestId("viewer-pending")).toHaveText("Видео создаётся");
  await expect(page.getByTestId("viewer-prompt")).toContainText("Волна разбивается о маяк");
  await expect(page.getByText("MiniMax H3").last()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("viewer-pending")).toHaveCount(0);

  // Панель свободна: пока видео делается, запускаются картинки.
  await page.getByRole("radio", { name: "Изображение" }).click();
  await prompt.fill("Маяк на рассвете, акварель");
  await expect(run).toBeEnabled();
  const imageCost = await runCost(page);
  await run.click();
  await expect(pending).toHaveCount(3);
  await expect.poll(() => balance(page)).toBe(START_BALANCE - videoCost - imageCost);
  // Картинки не ждут обработки видео (опрос принимает видео в фоне): обычное ожидание.
  await expect(page.getByTestId("card-ready").locator("img")).toHaveCount(2);

  // Видео само встало на место карточки: превью-кадр и значок длительности.
  await expect(pending).toHaveCount(0, { timeout: 30_000 });
  const duration = page.getByTestId("card-duration");
  await expect(duration).toHaveCount(1);
  await expect(duration).toHaveText(/^0:0\d$/);
  await expect(page.getByTestId("card-ready").filter({ has: duration }).locator("img")).toHaveJSProperty("complete", true);

  await page.screenshot({ path: "test-results/generation-video.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/generation-video-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Ошибка провайдера: причина на карточке, кредиты вернулись.
  await page.getByRole("radio", { name: "Видео" }).click();
  await prompt.fill("Шторм у маяка [fake:error]");
  await run.click();
  const failed = page.getByTestId("card-failed");
  await expect(failed).toHaveCount(1, { timeout: 15_000 });
  await expect(failed).toContainText("Кредиты вернулись");
  await expect.poll(() => balance(page)).toBe(START_BALANCE - videoCost - imageCost);
});
