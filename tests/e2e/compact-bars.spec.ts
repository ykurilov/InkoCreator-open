import { expect, test, type Locator, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Телефон: верх студии и нижний ряд панели промпта — по одной строке, чтобы лента получила больше высоты.
// Верх: меню, вкладки ленты (без чисел), «Вид». Баланс — в боковом меню.
// Низ: модель, шестерёнка со значком числа вариантов, «Создать» с итоговой ценой.

type Box = { x: number; y: number; width: number; height: number };

const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
const box = async (locator: Locator): Promise<Box> => (await locator.boundingBox())!;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const centerY = (b: Box) => b.y + b.height / 2;

/** Цели стоят одним рядом слева направо: центры на одной высоте, не налезают друг на друга, между ними 8 px, все в пределах `within`. */
async function expectOneRow(targets: Locator[], within: Box, name: string) {
  const boxes = await Promise.all(targets.map(box));
  for (const [i, b] of boxes.entries()) {
    expect(Math.abs(centerY(b) - centerY(boxes[0]!)), `${name}: цель ${i} в том же ряду`).toBeLessThanOrEqual(4);
    expect(b.height, `${name}: цель ${i} высотой 44`).toBeGreaterThanOrEqual(44);
    expect(b.x, `${name}: цель ${i} не за левым краем`).toBeGreaterThanOrEqual(within.x - 0.5);
    expect(b.x + b.width, `${name}: цель ${i} не за правым краем`).toBeLessThanOrEqual(within.x + within.width + 0.5);
    const next = boxes[i + 1];
    if (next) {
      expect(overlaps(b, next), `${name}: цели ${i} и ${i + 1} не перекрываются`).toBe(false);
      expect(next.x - (b.x + b.width), `${name}: зазор ${i}–${i + 1}`).toBeGreaterThanOrEqual(8 - 0.5);
    }
  }
}

async function signIn(page: Page, balance: number, results = 1) {
  await page.request.post("/api/test/login", { data: { email: unique("compact"), balance } });
  for (let i = 0; i < results; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 2, prompt: `одна строка ${i}` }) });
    expect(response.status()).toBe(201);
  }
}

const headerTargets = (page: Page) => [
  page.getByRole("button", { name: "Меню" }),
  page.getByRole("tablist", { name: "Фильтр ленты" }),
  page.getByRole("button", { name: "Вид", exact: true }),
];
const paramTargets = (page: Page) => [
  page.getByRole("button", { name: /^Модель:/ }),
  page.getByTestId("settings-button"),
  page.getByTestId("run-button"),
];

for (const [width, height] of [
  [375, 667],
  [390, 844],
] as const) {
  test(`телефон ${width}×${height}: шапка и нижний ряд панели — по одной строке, баланс в меню @phone-only @phone`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signIn(page, 1_000_000, 2);
    await page.goto("/");
    await expect(page.getByTestId("card-ready")).not.toHaveCount(0, { timeout: 20_000 });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      // Смена темы плавная, картинки догружаются: снимок — когда всё встало.
      await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
      });
      await expect(page.locator(".card-media__img:not(.is-loaded)")).toHaveCount(0);
      await page.screenshot({ path: `test-results/compact-bars-${width}x${height}-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: "light" });

    const viewport = { x: 0, y: 0, width, height };
    await expectOneRow(headerTargets(page), viewport, "шапка");
    // Чисел у вкладок нет, баланса в шапке нет.
    await expect(page.locator(".feed-tabs .yk-tab__count:visible")).toHaveCount(0);
    await expect(page.getByTestId("balance")).toBeHidden();
    // «Избранное» достаётся прокруткой строки целиком.
    const favorites = page.getByRole("tab", { name: "Избранное" });
    await favorites.scrollIntoViewIfNeeded();
    const list = await box(page.getByRole("tablist", { name: "Фильтр ленты" }));
    const fav = await box(favorites);
    expect(fav.x).toBeGreaterThanOrEqual(list.x - 0.5);
    expect(fav.x + fav.width).toBeLessThanOrEqual(list.x + list.width + 0.5);

    const bar = await box(page.getByTestId("prompt-bar"));
    await expectOneRow(paramTargets(page), bar, "нижний ряд панели");
    // Цена на «Создать» — итог, без разбивки.
    await expect(page.getByTestId("run-button")).toHaveText(/^Создать\s*[\d\s]+$/);
    await expect(page.getByTestId("run-button").getByTestId("run-variants")).toHaveCount(0);

    // Баланс — в боковом меню.
    await page.getByRole("button", { name: "Меню" }).tap();
    await expect(page.getByTestId("menu-balance")).toBeVisible();
    await expect(page.getByTestId("menu-balance")).toContainText(/1\s000\s000|\d/);
    await page.screenshot({ path: `test-results/compact-bars-${width}x${height}-menu.png` });
  });
}

test("телефон: режим значками слева вверху, значок числа вариантов, разбивка цены в шторке @phone-only @phone", async ({ page }) => {
  await signIn(page, 1_000_000, 0);
  await page.goto("/");
  const bar = page.getByTestId("prompt-bar");
  const image = page.getByRole("radio", { name: "Изображение" });
  const video = page.getByRole("radio", { name: "Видео" });

  // Касание значка переключает режим, выбранный отмечен.
  await expect(bar).toHaveAttribute("data-mode", "image");
  await expect(image).toBeChecked();
  await video.tap();
  await expect(bar).toHaveAttribute("data-mode", "video");
  await expect(video).toBeChecked();
  await image.tap();
  await expect(bar).toHaveAttribute("data-mode", "image");

  // Число вариантов — в шторке за шестерёнкой.
  const gear = page.getByTestId("settings-button");
  await gear.tap();
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  const less = sheet.getByRole("button", { name: "Меньше вариантов" });
  while (await less.isEnabled()) await less.tap();
  const math = sheet.getByTestId("run-variants");
  await expect(math).toHaveText(/^1 × \d+ = \d+/);
  await sheet.getByRole("button", { name: "Больше вариантов" }).tap();
  await expect(math).toHaveText(/^2 × \d+ = \d+/);
  const [count, per, total] = (await math.textContent())!.replace(/\s(?=\d{3})/g, "").match(/\d+/g)!.map(Number);
  expect(count! * per!).toBe(total);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  const runTotal = Number((await page.getByTestId("run-button").locator(".run-button__cost").textContent())!.replace(/\D/g, ""));
  expect(runTotal).toBe(total);

  // Шестерёнка ровно по центру кнопки.
  const [button, icon] = await Promise.all([gear.boundingBox(), gear.locator("svg").boundingBox()]);
  expect(Math.abs(icon!.x + icon!.width / 2 - (button!.x + button!.width / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(icon!.y + icon!.height / 2 - (button!.y + button!.height / 2))).toBeLessThanOrEqual(1);
});

test("телефон: не хватает кредитов — видно и сколько на счёте @phone-only @phone", async ({ page }) => {
  await signIn(page, 5, 0);
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Маяк в тумане");
  const blocker = page.getByTestId("run-blocker");
  await expect(blocker).toContainText("Не хватает кредитов");
  await expect(blocker).toContainText("5");
  await expect(page.getByTestId("run-button")).toBeDisabled();
});

test("телефон 320 px и альбом: нижний ряд панели в одну строку, ничего не обрезано @phone-only @phone", async ({ page }) => {
  await signIn(page, 1_000_000, 1);
  for (const [width, height] of [
    [320, 568],
    [430, 932],
    [667, 375],
    [844, 390],
  ] as const) {
    await page.setViewportSize({ width, height });
    if (width === 320) await page.goto("/");
    await expect(page.getByTestId("card-ready")).not.toHaveCount(0, { timeout: 20_000 });
    const bar = await box(page.getByTestId("prompt-bar"));
    await expectOneRow(paramTargets(page), bar, `панель ${width}×${height}`);
    if (width <= 700) await expectOneRow(headerTargets(page), { x: 0, y: 0, width, height }, `шапка ${width}×${height}`);
    // Подпись «Создать» и цена целиком внутри кнопки.
    const run = await box(page.getByTestId("run-button"));
    for (const part of [".run-button__label", ".run-button__cost"]) {
      const b = await box(page.getByTestId("run-button").locator(part));
      expect(b.x, `${part} ${width}`).toBeGreaterThanOrEqual(run.x);
      expect(b.x + b.width, `${part} ${width}`).toBeLessThanOrEqual(run.x + run.width + 0.5);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/compact-bars-${width}x${height}.png` });
  }
});
