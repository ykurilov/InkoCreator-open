import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";

// Шторка «Настройки» на телефоне: каждая настройка — строка со значением, касание раскрывает варианты с ценой,
// выбор сразу применяется. Закрывается крестиком, смахиванием вниз за шапку и кнопкой «назад».

type Finger = { x: number; y: number };

async function signIn(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `settings-sheet-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Маяк в тумане");
}

const runCost = async (page: Page) => Number((await page.getByTestId("run-button").locator(".run-button__cost").innerText()).replace(/\D/g, ""));

async function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", fingers: Finger[]) {
  await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: fingers.map((f, id) => ({ x: f.x, y: f.y, id })) });
}

/** Свёрнутая шторка целиком на экране и без прокрутки внутри. */
async function expectFits(page: Page, sheet: Locator) {
  await settled(page);
  const box = (await sheet.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(await sheet.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
}

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));

async function shoot(page: Page, name: string) {
  await settled(page);
  await page.screenshot({ path: `test-results/${name}-light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: `test-results/${name}-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
}

test("телефон: строка раскрывает варианты, выбор меняет цену, смахивание вниз и «назад» закрывают @phone-only @phone", async ({ page }) => {
  await signIn(page);
  const gear = page.getByTestId("settings-button");
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  const before = await runCost(page);

  await gear.tap();
  await expectFits(page, sheet);
  await shoot(page, "settings-sheet-phone");

  // Строка «Разрешение: 1K» раскрывает список с ценой у каждого варианта; открыт один список.
  const resolution = sheet.getByRole("button", { name: /^Разрешение:/ });
  await resolution.tap();
  await expect(resolution).toHaveAttribute("aria-expanded", "true");
  const options = sheet.getByRole("group", { name: "Разрешение" });
  await expect(options.getByRole("button", { name: /4K/ })).toContainText("за вариант");
  await shoot(page, "settings-sheet-phone-open");
  await sheet.getByRole("button", { name: /^Пропорции:/ }).tap();
  await expect(options).toHaveCount(0);
  await expect(sheet.getByRole("group", { name: "Пропорции" })).toBeVisible();
  await shoot(page, "settings-sheet-phone-aspects");

  // Выбор сразу применяется и сворачивает список; итог — на «Создать».
  await resolution.tap();
  await options.getByRole("button", { name: /4K/ }).tap();
  await expect(sheet.getByRole("button", { name: "Разрешение: 4K" })).toHaveAttribute("aria-expanded", "false");
  await expect(sheet.getByRole("group")).toHaveCount(1); // только «Сколько вариантов»
  await expect.poll(() => runCost(page)).toBeGreaterThan(before);

  // Смахивание вниз за полоску закрывает шторку.
  const cdp = await page.context().newCDPSession(page);
  const grip = (await sheet.locator(".yk-sheet__grip").boundingBox())!;
  const from = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  await touch(cdp, "touchStart", [from]);
  for (let step = 1; step <= 8; step++) await touch(cdp, "touchMove", [{ x: from.x, y: from.y + step * 40 }]);
  await touch(cdp, "touchEnd", []);
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);

  // «Назад» закрывает шторку и оставляет на странице; крестик — тоже.
  await gear.tap();
  await expect(sheet).toBeVisible();
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
  await gear.tap();
  await sheet.getByRole("button", { name: "Закрыть" }).tap();
  await expect(sheet).toHaveCount(0);

  // Видео: те же строки, длинный список длительностей — плитками с ценой.
  await page.getByRole("radio", { name: "Видео" }).tap();
  await gear.tap();
  await expectFits(page, sheet);
  await sheet.getByRole("button", { name: /^Длительность:/ }).tap();
  await shoot(page, "settings-sheet-phone-video");
});

test("телефон: шторка, убранная не крестиком, не оставляет записи в истории; двойное закрытие не уводит со страницы @phone-only @phone", async ({ page }) => {
  await signIn(page);
  const marked = () => page.evaluate(() => (window.history.state as Record<string, unknown> | null)?.settingsSheet === true);

  // Поворот телефона: шторка выбора модели стала меню — своя запись снята, «назад» не пропадает впустую.
  await page.getByRole("button", { name: "Модель" }).tap();
  await expect(page.getByRole("dialog", { name: "Модель" })).toBeVisible();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(marked).toBe(false);
  // Повернули обратно: снова шторка со своей записью, «назад» закрывает её и оставляет на странице.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("dialog", { name: "Модель" })).toBeVisible();
  await expect.poll(marked).toBe(true);
  await page.goBack();
  await expect(page.getByRole("dialog", { name: "Модель" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);

  // Крестик дважды подряд: запись снимается один раз, человек остаётся на странице.
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  await page.getByTestId("settings-button").tap();
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Закрыть" }).evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  await expect(sheet).toHaveCount(0);
  await expect.poll(marked).toBe(false);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
});

test("компактная панель на низком окне компьютера: та же шторка, на экране без прокрутки", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await signIn(page);
  await page.getByTestId("settings-button").click();
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  await expectFits(page, sheet);
  await sheet.getByRole("button", { name: /^Разрешение:/ }).click();
  await shoot(page, "settings-sheet-desktop");
});
