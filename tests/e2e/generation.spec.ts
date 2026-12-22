import { expect, test, type Page } from "@playwright/test";

// US1 на подделке провайдера: цена от параметров, мгновенные карточки «в работе», параллельный запуск,
// смена на картинки без перезагрузки, ошибка варианта с причиной и возвратом кредитов.
// Деньги, повторы, сроки и гонки проверяют интеграционные тесты generation-*.

const START_BALANCE = 100_000;

async function balance(page: Page): Promise<number> {
  const label = await page.getByTestId("balance").getAttribute("aria-label");
  return Number(label!.replace(/\D/g, ""));
}

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

test("генерация: цена, карточки «в работе», параллельный запуск, картинки и возврат за ошибку", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await expect(page.getByTestId("balance")).toBeVisible();

  const prompt = page.getByLabel("Промпт");
  const run = page.getByTestId("run-button");
  await expect(run).toBeDisabled();
  // [fake:slow] — первый запуск ещё «в работе», когда уходит второй: без гонки со скоростью подделки.
  await prompt.fill("Лиса в осеннем лесу, акварель [fake:slow]");
  await expect(run).toBeEnabled();

  // Цена меняется от параметров: качество и число вариантов.
  await page.getByRole("button", { name: /^Качество:/ }).click();
  await page.getByRole("dialog", { name: "Качество" }).getByText("Черновик").click();
  const twoDrafts = await runCost(page);
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  await expect(page.getByTestId("variant-count")).toHaveText("1/4");
  expect(await runCost(page)).toBe(twoDrafts / 2);
  await page.getByRole("button", { name: "Больше вариантов" }).click();
  await expect.poll(() => runCost(page)).toBe(twoDrafts);
  await page.getByRole("button", { name: /^Качество:/ }).click();
  await page.getByRole("dialog", { name: "Качество" }).getByText("Высокое").click();
  await expect.poll(() => runCost(page)).toBeGreaterThan(twoDrafts);
  await page.getByRole("button", { name: /^Качество:/ }).click();
  await page.getByRole("dialog", { name: "Качество" }).getByText("Черновик").click();

  // Первый запуск: две карточки «в работе» сразу, монетка уменьшилась на цену с кнопки.
  const firstCost = await runCost(page);
  await run.click();
  await expect(page.getByTestId("card-pending")).toHaveCount(2);
  await expect.poll(() => balance(page)).toBe(START_BALANCE - firstCost);

  // Второй запуск, не дожидаясь первого: один вариант получится, другой — нет.
  await prompt.fill("Лиса в зимнем лесу [fake:partial]");
  const secondCost = await runCost(page);
  await run.click();
  await expect(page.getByTestId("card-pending")).toHaveCount(4);
  await expect.poll(() => balance(page)).toBe(START_BALANCE - firstCost - secondCost);

  // Карточки сами сменились картинками, без перезагрузки.
  await expect(page.getByTestId("card-pending")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("card-ready")).toHaveCount(3);
  await expect(page.getByTestId("card-ready").first().locator("img")).toHaveJSProperty("complete", true);

  // Ошибка варианта: причина видна, кредиты за него вернулись.
  const failed = page.getByTestId("card-failed");
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText("Кредиты вернулись");
  await expect.poll(() => balance(page)).toBe(START_BALANCE - firstCost - secondCost / 2);

  await page.screenshot({ path: "test-results/generation-studio.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/generation-studio-dark.png" });
});

test("повторное нажатие, пока запуск в пути, второй генерации не шлёт; после ответа панель сразу готова", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-twice-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Маяк в тумане [fake:slow]");

  // Ответ на запуск придерживаем: в это время жмём ещё раз мышью и с клавиатуры.
  const launches: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    launches.push(route.request().url());
    if (launches.length === 1) await held;
    await route.continue();
  });
  const run = page.getByTestId("run-button");
  await run.click();
  await expect.poll(() => launches.length).toBe(1);
  // Кнопка показывает, что занята; жмём всё равно — нажатие не должно ничего отправить.
  await expect(run).toHaveAttribute("aria-disabled", "true");
  await run.click({ force: true });
  await page.getByLabel("Промпт").press("ControlOrMeta+Enter");
  release();
  await expect(page.getByTestId("card-pending")).toHaveCount(2);
  expect(launches).toHaveLength(1);

  await run.click();
  await expect(page.getByTestId("card-pending")).toHaveCount(4);
  expect(launches).toHaveLength(2);
});

test("черновик со старыми параметрами приводится к каталогу; неактивная «Создать» всегда объяснена", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-draft-${unique}@test.local`, balance: START_BALANCE } });
  const { user } = (await (await page.request.get("/api/bootstrap")).json()) as { user: { id: string } };
  await page.addInitScript((userId) => {
    const draft = { prompt: "", modelId: "retired-model", quality: "ultra", resolution: "8K", aspect: "7:1", count: 9, references: [] };
    localStorage.setItem(`yk-prompt-draft:${userId}`, JSON.stringify(draft));
  }, user.id);
  await page.goto("/");
  const run = page.getByTestId("run-button");
  await expect(run).toBeDisabled();
  await expect(run).toHaveAttribute("data-tip", "Опишите, что создать");
  await expect(page.getByTestId("run-blocker")).toHaveCount(0);
  await page.getByLabel("Промпт").fill("Сова на ветке");
  await expect(run).toBeEnabled();
  await expect(run).toHaveAttribute("data-tip", "Создать · ⌘↵");
  expect(await runCost(page)).toBeGreaterThan(0);
});

test("телефон: настройки за шестерёнкой — шторка меняет параметры и цену @phone @phone-only", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-phone-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Маяк в тумане");
  await expect(page.getByRole("group", { name: "Сколько вариантов" })).toBeHidden();
  const before = await runCost(page);

  await page.getByTestId("settings-button").tap();
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  await sheet.getByRole("button", { name: /^Разрешение:/ }).tap();
  await sheet.getByRole("group", { name: "Разрешение" }).getByRole("button", { name: /4K/ }).tap();
  await expect(sheet.getByRole("button", { name: "Разрешение: 4K" })).toHaveAttribute("aria-expanded", "false");
  await sheet.getByRole("button", { name: "Больше вариантов" }).tap();
  await expect(sheet.getByTestId("variant-count")).toHaveText(/^3\//);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  expect(await runCost(page)).toBeGreaterThan(before);
});

test("«Авто» по умолчанию: карточка «в работе» и готовая картинка; 2K у GPT — пропорция уступает", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-auto-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  const aspect = page.getByRole("button", { name: /^Пропорции:/ });
  await expect(aspect).toHaveAccessibleName("Пропорции: Авто");

  await page.getByLabel("Промпт").fill("Горы на закате, широкий баннер");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  await page.getByTestId("run-button").click();
  await expect(page.getByTestId("card-pending")).toHaveCount(1);
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  await page.getByRole("button", { name: /^Разрешение:/ }).click();
  await page.getByRole("dialog", { name: "Разрешение" }).getByText("2K", { exact: true }).click();
  await expect(aspect).toHaveAccessibleName("Пропорции: 1:1");
  await aspect.click();
  await expect(page.getByRole("dialog", { name: "Пропорции" })).toContainText("только 1K");
});

test("пропорции на компьютере: плитки со значками помещаются без прокрутки, новая пропорция уходит в запуск", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-aspects-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Панорама ночного города");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();

  const aspect = page.getByRole("button", { name: /^Пропорции:/ });
  await aspect.click();
  const dialog = page.getByRole("dialog", { name: "Пропорции" });
  const choices = dialog.getByRole("group", { name: "Пропорции" }).getByRole("button");
  await expect(choices).toHaveCount(11);
  await expect(dialog.locator(".aspect-shape")).toHaveCount(11);
  expect(await dialog.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);

  await choices.filter({ hasText: /^21:9$/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(aspect).toHaveAccessibleName("Пропорции: 21:9");
  const launched = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/generations" && request.method() === "POST");
  await page.getByTestId("run-button").click();
  expect((await launched).postDataJSON()).toMatchObject({ modelId: "gpt-image-2.6-sunburst", aspect: "21:9" });
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
});

test("Seedream 5.0 Pro в выборе модели: описание, только 1K и 2K, без «Авто» без референсов, цена 2K вдвое выше", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-seedream-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Чайник на подоконнике");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();

  await page.getByRole("button", { name: /^Модель:/ }).click();
  const models = page.getByRole("dialog", { name: "Модель" });
  await expect(models).toContainText("Seedream 5.0 Pro");
  await expect(models).toContainText("Сильна в точных правках");
  await models.getByRole("region", { name: "Все модели" }).getByText("Seedream 5.0 Pro", { exact: true }).click();
  await expect(page.getByRole("button", { name: /^Модель:/ })).toHaveAccessibleName("Модель: Seedream 5.0 Pro");
  await expect(page.getByRole("button", { name: /^Качество:/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Пропорции:/ })).not.toHaveAccessibleName("Пропорции: Авто");

  await page.getByRole("button", { name: /^Пропорции:/ }).click();
  await expect(page.getByRole("dialog", { name: "Пропорции" }).getByText("Авто", { exact: true })).toHaveCount(0);
  await page.getByRole("dialog", { name: "Пропорции" }).getByText("9:16", { exact: true }).click();

  await page.getByRole("button", { name: /^Разрешение:/ }).click();
  const resolutions = page.getByRole("dialog", { name: "Разрешение" });
  await expect(resolutions.getByText("4K", { exact: true })).toHaveCount(0);
  await resolutions.getByText("1K", { exact: true }).click();
  const oneK = await runCost(page);
  await page.getByRole("button", { name: /^Разрешение:/ }).click();
  await page.getByRole("dialog", { name: "Разрешение" }).getByText("2K", { exact: true }).click();
  await expect.poll(() => runCost(page)).toBeGreaterThanOrEqual(oneK * 2 - 1);

  await page.getByTestId("run-button").click();
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
});

test("«Без фона»: у GPT Image 2.6 и Seedream 5.5, не у Nano Banana 2.1; шахматка в ленте и просмотре, «Повторить» его сохраняет", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-nobg-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Красное яблоко, отдельный предмет");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  // Модель по умолчанию — GPT Image 2.6 Sunburst: «Без фона» есть, у Nano Banana 2.1 его нет.
  await expect(page.getByRole("button", { name: /^Фон:/ })).toHaveAccessibleName("Фон: С фоном");
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Nano Banana 2.1", { exact: true }).click();
  await expect(page.getByRole("button", { name: /^Фон:/ })).toHaveCount(0);

  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Seedream 5.5", { exact: true }).click();
  const background = page.getByRole("button", { name: /^Фон:/ });
  await expect(background).toHaveAccessibleName("Фон: С фоном");
  const opaqueCost = await runCost(page);
  await background.click();
  await page.getByRole("dialog", { name: "Фон" }).getByText("Без фона", { exact: true }).click();
  await expect(background).toHaveAccessibleName("Фон: Без фона");
  expect(await runCost(page)).toBe(opaqueCost);

  await page.getByTestId("run-button").click();
  const card = page.getByTestId("card-ready");
  await expect(card).toHaveCount(1, { timeout: 15_000 });
  await expect(card.locator("[data-transparent]")).toHaveCount(1);

  await card.click();
  const viewer = page.getByTestId("viewer");
  await expect(viewer).toContainText("Без фона");
  await expect(viewer.locator("[data-transparent]")).toHaveCount(1);
  await page.screenshot({ path: "test-results/viewer-transparent.png" });
  await page.getByRole("button", { name: "Повторить" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: /^Фон:/ })).toHaveAccessibleName("Фон: Без фона");
});

test("Nano Banana 3 в выборе модели: переключатель «Без фона» есть, у 2.1 его нет, запуск даёт прозрачную карточку", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `gen-nb3-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Красное яблоко, отдельный предмет");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();

  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Nano Banana 2.1", { exact: true }).click();
  await expect(page.getByRole("button", { name: /^Фон:/ })).toHaveCount(0);

  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Nano Banana 3", { exact: true }).click();
  const background = page.getByRole("button", { name: /^Фон:/ });
  await expect(background).toHaveAccessibleName("Фон: С фоном");
  await background.click();
  await page.getByRole("dialog", { name: "Фон" }).getByText("Без фона", { exact: true }).click();
  await expect(background).toHaveAccessibleName("Фон: Без фона");

  await page.getByTestId("run-button").click();
  const card = page.getByTestId("card-ready");
  await expect(card).toHaveCount(1, { timeout: 15_000 });
  await expect(card.locator("[data-transparent]")).toHaveCount(1);
});
