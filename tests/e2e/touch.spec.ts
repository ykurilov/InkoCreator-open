import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { launchBody } from "../helpers/generations";

// Сенсорный экран: поля без автоувеличения, без двойного касания и «резинки», цели 44 px с зазорами 8 px,
// панель промпта над полоской «домой» и не на весь экран, вкладки ленты видны, «Вернуть» у большого пальца.
// Правила привязаны к сенсорному вводу, а не к ширине: альбомный телефон тоже проверяется.

type Box = { x: number; y: number; width: number; height: number };

const fixture = readFileSync(new URL("../fixtures/images/apple.webp", import.meta.url));
/** Разные файлы: одинаковый файл второй раз — тот же референс, панель его не повторит. */
const webp = async (index: number) => ({
  name: `apple-${index}.webp`,
  mimeType: "image/webp",
  buffer: await sharp(fixture).modulate({ hue: index * 30 }).webp().toBuffer(),
});
const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const box = async (locator: Locator): Promise<Box> => (await locator.boundingBox())!;

/** Расстояние между прямоугольниками: 0 — касаются или пересекаются. */
function gapBetween(a: Box, b: Box): number {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  return Math.max(dx, dy);
}
const intersects = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function signInWithResults(page: Page, launches = 1) {
  await page.request.post("/api/test/login", { data: { email: unique("touch"), balance: 1_000_000 } });
  for (let i = 0; i < launches; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: `касание ${i}` }) });
    expect(response.status()).toBe(201);
  }
}

/** Выем и полоска «домой» iPhone — настоящий env(safe-area-inset-*), как на устройстве. */
async function emulateSafeArea(page: Page, insets: { top?: number; bottom?: number; left?: number; right?: number }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
}

async function expectTarget(locator: Locator, name: string) {
  const b = await box(locator);
  expect(b.width, `${name}: ширина`).toBeGreaterThanOrEqual(44);
  expect(b.height, `${name}: высота`).toBeGreaterThanOrEqual(44);
}

test("телефон: поля 16 px, без двойного касания и «резинки», цели 44 px и зазоры 8 px @phone-only @phone", async ({ page }) => {
  await signInWithResults(page);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).not.toHaveCount(0, { timeout: 20_000 });

  // iPhone увеличивает страницу при фокусе в поле мельче 16 px; масштаб пальцами при этом не запрещён.
  await expect(page.getByLabel("Промпт")).toHaveCSS("font-size", "16px");
  expect(await page.locator("meta[name=viewport]").getAttribute("content")).not.toMatch(/maximum-scale|user-scalable/);
  await expect(page.locator("html")).toHaveCSS("touch-action", "manipulation");
  await expect(page.locator("html")).toHaveCSS("overscroll-behavior-y", "none");

  const tabs = ["Все", "Изображения", "Видео", "Избранное"].map((name) => tab(page, name));
  const view = page.getByRole("button", { name: "Вид", exact: true });
  // Шапка — одна строка: меню, вкладки, «Вид»; баланс — в боковом меню.
  const menu = page.getByRole("button", { name: "Меню" });
  const tabList = page.getByRole("tablist", { name: "Фильтр ленты" });
  const params = [
    page.getByRole("button", { name: /^Модель:/ }),
    page.getByTestId("settings-button"),
    page.getByTestId("run-button"),
  ];
  for (const [i, target] of [...tabs, view, menu, ...params, page.getByRole("radio", { name: "Изображение" }), page.getByRole("radio", { name: "Видео" }), page.getByTestId("reference-add")].entries()) {
    await expectTarget(target, `цель ${i}`);
  }

  // Зазоры: соседние вкладки, меню и строка вкладок, строка вкладок и «Вид», ряд параметров.
  const gaps: [Locator, Locator][] = [
    ...tabs.slice(1).map((t, i): [Locator, Locator] => [tabs[i]!, t]),
    [menu, tabList],
    [tabList, view],
    ...params.slice(1).map((p, i): [Locator, Locator] => [params[i]!, p]),
  ];
  for (const [i, [a, b]] of gaps.entries()) expect(gapBetween(await box(a), await box(b)), `зазор ${i}`).toBeGreaterThanOrEqual(8);

  // «Избранное» достаётся прокруткой строки и тогда видно целиком, не обрезано соседней кнопкой.
  await tabs[3]!.scrollIntoViewIfNeeded();
  const list = await box(tabList);
  const favorites = await box(tabs[3]!);
  expect(favorites.x).toBeGreaterThanOrEqual(list.x - 0.5);
  expect(favorites.x + favorites.width).toBeLessThanOrEqual(list.x + list.width + 0.5);

  // Плитка фото открывает его крупно (там большая «Убрать»); крестик — кружок в углу, цель 32 px выходит за край
  // плитки наружу и не закрывает её середину.
  await page.getByTestId("reference-input").setInputFiles(await Promise.all([webp(1), webp(2)]));
  const removes = page.getByRole("button", { name: "Убрать референс" });
  await expect(removes).toHaveCount(2);
  const remove = await box(removes.first());
  expect(remove.width, "крестик: ширина").toBeGreaterThanOrEqual(32);
  expect(remove.height, "крестик: высота").toBeGreaterThanOrEqual(32);
  const tile = await box(page.getByRole("button", { name: "Открыть референс 1" }));
  await expectTarget(page.getByRole("button", { name: "Открыть референс 1" }), "открыть фото");
  expect(remove.x + remove.width, "крестик выходит вправо").toBeGreaterThan(tile.x + tile.width);
  expect(remove.y, "крестик выходит вверх").toBeLessThan(tile.y);
  const centerHitsTile = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x!, y!)?.closest("button")?.getAttribute("aria-label"),
    [tile.x + tile.width / 2, tile.y + tile.height / 2],
  );
  expect(centerHitsTile).toBe("Открыть референс 1");
  expect(gapBetween(remove, await box(removes.nth(1)))).toBeGreaterThanOrEqual(8);
  expect(intersects(remove, await box(page.getByRole("button", { name: "Открыть референс 2" }))), "крестик не заходит на соседнюю плитку").toBe(false);
  await page.screenshot({ path: "test-results/touch-phone-feed.png" });
  await removes.first().tap();
  await expect(removes).toHaveCount(1);
});

test("телефон 320 px: подпись модели не налезает на шестерёнку, строку вкладок видно, что можно листать @phone-only @phone", async ({ page }) => {
  await signInWithResults(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).not.toHaveCount(0, { timeout: 20_000 });

  const gear = page.getByTestId("settings-button");
  const g = await box(gear);
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[data-testid=settings-button]") !== null, [
    g.x + g.width / 2,
    g.y + g.height / 2,
  ]);
  expect(hit).toBe(true);
  expect(gapBetween(await box(page.getByRole("button", { name: /^Модель:/ })), g)).toBeGreaterThanOrEqual(8);

  // На 320 px вкладки помещаются впритык; на ещё более узком экране они не помещаются: у строки есть признак продолжения, «Избранное» достаётся прокруткой.
  await page.setViewportSize({ width: 280, height: 568 });
  const scroller = page.getByTestId("feed-tabs-scroller");
  await expect(scroller).toHaveAttribute("data-more-end", "true");
  await tab(page, "Избранное").scrollIntoViewIfNeeded();
  await expect(scroller).toHaveAttribute("data-more-start", "true");
  await page.screenshot({ path: "test-results/touch-phone-320.png" });
});

test("телефон: панель промпта над полоской «домой», не на весь экран, лента видна до конца, сколько вариантов и цена @phone-only @phone", async ({ page }) => {
  await signInWithResults(page, 3);
  await emulateSafeArea(page, { top: 47, bottom: 34 });
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(12, { timeout: 20_000 });
  const dock = page.getByTestId("prompt-bar");
  const run = page.getByTestId("run-button");

  // Портрет: панель прижата к низу экрана без зазора, а кнопки — выше полоски «домой».
  let bar = await box(dock);
  expect(bar.y + bar.height).toBe(844);
  const runBox = await box(run);
  expect(runBox.y + runBox.height).toBeLessThanOrEqual(844 - 34);

  // Почём каждый вариант — в шторке «2 × 12 = 24», на «Создать» — итог.
  await page.getByTestId("settings-button").click();
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  const math = sheet.getByTestId("run-variants");
  const [count, per] = (await math.textContent())!.match(/\d+/g)!.map(Number);
  expect(count).toBeGreaterThanOrEqual(1);
  const total = Number((await run.locator(".run-button__cost").textContent())!.replace(/\D/g, ""));
  expect(count! * per!).toBe(total);
  await sheet.getByRole("button", { name: "Больше вариантов" }).click();
  await expect(math).toContainText(`${count! + 1} ×`);
  await page.keyboard.press("Escape");

  // Длинный текст и пять фото: панель не больше половины экрана, лента прокручивается до конца над панелью.
  await page.getByLabel("Промпт").fill("Очень длинное описание сцены с подробностями света, камеры и настроения. ".repeat(12));
  await page.getByTestId("reference-input").setInputFiles(await Promise.all([1, 2, 3, 4, 5].map(webp)));
  await expect(page.getByTestId("reference-thumb")).toHaveCount(5, { timeout: 15_000 });
  await page.setViewportSize({ width: 375, height: 667 });
  bar = await box(dock);
  expect(bar.height / 667, "доля экрана в портрете").toBeLessThanOrEqual(0.5);
  const feed = page.getByLabel("Результаты");
  await feed.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  const lastBottom = Math.max(
    ...(await page.locator(".feed-grid__cell").evaluateAll((cells) => cells.map((c) => c.getBoundingClientRect().bottom))),
  );
  expect(lastBottom).toBeLessThanOrEqual(bar.y);
  await page.screenshot({ path: "test-results/touch-phone-bar-full.png" });

  // Альбом: панель не закрывает шапку и вкладки, занимает не больше 55 % высоты, «Создать» выше полоски «домой».
  await emulateSafeArea(page, { left: 47, right: 47, bottom: 21 });
  for (const [width, height] of [
    [844, 390],
    [667, 375],
  ] as const) {
    await page.setViewportSize({ width, height });
    bar = await box(dock);
    expect(bar.height / height, `доля экрана ${width}×${height}`).toBeLessThanOrEqual(0.55);
    expect(bar.y, `панель ниже вкладок ${width}×${height}`).toBeGreaterThanOrEqual((await box(tab(page, "Все"))).y + 44);
    const runBottom = await box(run).then((b) => b.y + b.height);
    expect(runBottom, `«Создать» выше полоски «домой» ${width}×${height}`).toBeLessThanOrEqual(height - 21);
    await expect(page.getByTestId("settings-button")).toBeVisible();
    await page.screenshot({ path: `test-results/touch-landscape-${width}x${height}.png` });
  }
});

test("телефон: пустого сердечка на карточке нет, избранное — в углу, цель 44 px, касание снимает @phone-only @phone", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: unique("heart"), balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: "Сердечко на телефоне", count: 1 }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  // Не в избранном — сердечка нет: ставят из просмотра.
  const card = page.locator(".feed-card").first();
  const heart = card.getByTestId("card-favorite");
  await expect(heart).toBeHidden();
  await card.screenshot({ path: "test-results/touch-heart-phone.png" });

  expect((await page.request.put(`/api/results/${id}/favorite`)).ok()).toBe(true);
  await page.reload();
  await expect(heart).toBeVisible();
  await expect(heart).toHaveCSS("opacity", "1");
  await expectTarget(heart, "сердечко");
  const [c, h] = [await box(card), await box(heart)];
  expect(h.x - c.x).toBeLessThanOrEqual(4);
  expect(h.y - c.y).toBeLessThanOrEqual(4);
  await card.screenshot({ path: "test-results/touch-heart-phone-liked.png" });

  // Касание снимает избранное и не открывает просмотр.
  await heart.tap();
  await expect(heart).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("viewer")).toHaveCount(0);
});

test("телефон: «Вернуть» после удаления — внизу у большого пальца, 44 px и дольше 6 секунд @phone-only @phone", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: unique("undo"), balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: "Удалить и вернуть", count: 1 }) });
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  await page.clock.install();
  await page.getByRole("link", { name: "Открыть: Удалить и вернуть" }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`));
  // На телефоне «Удалить» — в шторке «Ещё».
  await page.getByTestId("viewer").getByRole("button", { name: "Ещё" }).tap();
  await page.getByRole("dialog", { name: "Действия" }).getByRole("button", { name: "Удалить", exact: true }).tap();
  await expect(page.getByTestId("viewer")).toHaveCount(0);

  const undo = page.getByRole("button", { name: "Вернуть", exact: true });
  await expect(undo).toBeVisible();
  // Мерить, когда уведомление доехало: пока оно въезжает снизу, его место дробное, и размер приходит с ошибкой округления.
  await undo.evaluate((button) => Promise.all((button.closest(".yk-toast") ?? button).getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  const u = await box(undo);
  expect(u.height).toBeGreaterThanOrEqual(44);
  expect(u.y, "в нижней половине экрана").toBeGreaterThan(844 / 2);
  // Не на панели промпта: над ней.
  expect(u.y + u.height).toBeLessThanOrEqual((await box(page.getByTestId("prompt-bar"))).y);
  await page.screenshot({ path: "test-results/touch-undo-phone.png" });

  await page.clock.fastForward(7_000);
  await expect(undo).toBeVisible();
  await undo.tap();
  await expect(page.getByTestId("card-ready")).toHaveCount(1);
});
