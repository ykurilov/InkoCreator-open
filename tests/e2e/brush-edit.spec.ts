import { expect, test, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { feedPageSchema } from "@shared/api/feed";
import { editPriceOf, type EditAction } from "@shared/brush-edit";
import type { PublicCatalog } from "@shared/catalog";
import { launchBody } from "../helpers/generations";
import { animationsSettled, expectReachable, expectTabCycle } from "../helpers/viewer";

// «Править кистью» (specs/015-brush-edit) на подделке провайдера: экран, кисть («Изменить»), ластик стирает картинку
// («Убрать»), отмена, настройки и референсы в окне, цена, обе зоны сразу. Способ отправки, маска, склейка и возврат кредитов — в unit и integration тестах.

const SOURCE = "Кот на подоконнике, акварель";
const EDIT = "Наденьте на кота красную шапку";

type Bootstrap = { catalog: PublicCatalog; balance: number };
const bootstrap = async (page: Page) => (await (await page.request.get("/api/bootstrap")).json()) as Bootstrap;

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: SOURCE }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

const picture = (color: string) =>
  sharp({ create: { width: 256, height: 256, channels: 3, background: color } })
    .png()
    .toBuffer()
    .then((buffer) => ({ name: `ref-${color.slice(1)}.png`, mimeType: "image/png", buffer }));

/** Цена правки с настройками панели нового человека: GPT Image 2.6, среднее качество, 1K; варианты и референсы — свои. */
function expectedPrice(catalog: PublicCatalog, prompt: string, extra: { count?: number; references?: number; action?: EditAction } = {}) {
  const { count = 2, ...rest } = extra;
  const price = editPriceOf(
    { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count, prompt, ...rest, source: { width: 128, height: 128 } },
    catalog.markup,
    catalog.priceTable,
    catalog.models,
  );
  expect(price).not.toBeNull();
  return price!;
}

/** Штрих мышью поперёк холста на высоте `row` (доля). */
async function mouseStroke(page: Page, canvas: Locator, row = 0.5) {
  const box = (await canvas.boundingBox())!;
  const y = box.y + box.height * row;
  await page.mouse.move(box.x + box.width * 0.3, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + box.width * (0.3 + i * 0.05), y);
  await page.mouse.up();
}

/** Прозрачна ли картинка в окне в точке (доли): там стёрто ластиком. */
const erasedAt = (dialog: Locator, x: number, y: number) =>
  dialog.getByTestId("brush-picture").evaluate(
    (canvas: HTMLCanvasElement, [px, py]) => canvas.getContext("2d")!.getImageData(Math.round(canvas.width * px!), Math.round(canvas.height * py!), 1, 1).data[3] === 0,
    [x, y],
  );

/** Штрих пальцем: настоящие касания, как на телефоне. */
async function touchStroke(page: Page, canvas: Locator) {
  const box = (await canvas.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const y = box.y + box.height / 2;
  const at = (x: number) => [{ x: box.x + box.width * x, y, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0.3) });
  for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(0.3 + i * 0.05) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** «Назад» браузера или телефона: ждёт, пока страница её разберёт. */
const historyBack = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.addEventListener("popstate", () => setTimeout(resolve, 100), { once: true });
        history.back();
      }),
  );

/** Фокус клавиатуры ни разу не ушёл из окна — ни к кнопкам просмотра под ним, ни к меню страницы (Tab и Shift+Tab по кругу). */
const expectFocusStaysAbove = (page: Page) => expectTabCycle(page, page.getByRole("dialog", { name: "Править кистью" }), "кисти");

test("править кистью на компьютере: кисть, ластик стирает картинку, отмена, настройки и референсы, «Убрать» и «Изменить» по своим зонам", async ({ page }) => {
  const source = await readyImage(page, "brush");
  const { catalog, balance } = await bootstrap(page);
  // Один вариант (меняется в окне) и два референса: с компьютера и из буфера.
  const price = expectedPrice(catalog, EDIT, { count: 1, references: 2 });
  const removePrice = expectedPrice(catalog, EDIT, { count: 1, references: 2, action: "remove" });

  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await expect(page.getByRole("button", { name: "Повторить", exact: true })).toBeVisible();
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  const canvas = dialog.getByTestId("brush-canvas");
  const run = dialog.getByTestId("brush-run");
  await expect(dialog).toContainText("GPT Image 2.6");
  await expect(dialog.getByTestId("brush-keep-rest")).toBeChecked();
  const remove = dialog.getByTestId("brush-remove");
  const hint = dialog.getByTestId("brush-hint");
  await expect(run).toBeDisabled();
  await expect(remove).toBeDisabled();
  await expect(hint).toHaveText("Напишите, что сделать, — изменится вся картинка. Или покажите место: закрасьте кистью, обведите рамкой, укажите стрелкой. Что убрать — сотрите ластиком");
  await expect(dialog).not.toContainText("Меняется в панели снизу");

  // Настройки в окне — те же, что в панели: один вариант вместо двух, панель видит то же.
  await dialog.getByRole("button", { name: "Меньше вариантов" }).click();
  await expect(dialog.getByTestId("variant-count")).toHaveText("1/4");
  await dialog.getByTestId("brush-model").click();
  await expect(dialog.getByRole("dialog", { name: "Модель" })).toContainText("Seedream 5.5");
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("dialog", { name: "Модель" })).toBeHidden();
  await expect(dialog).toBeVisible();

  // Референсы: с компьютера через «+» и картинка из буфера (⌘V / Ctrl+V).
  await dialog.getByTestId("reference-input").setInputFiles(await picture("#3a7"));
  await expect(dialog.getByTestId("reference-thumb")).toHaveCount(1, { timeout: 15_000 });
  const pasted = await picture("#c33");
  await dialog.getByLabel("Что сделать", { exact: true }).evaluate((field, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "paste.png", { type: "image/png" }));
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [...pasted.buffer]);
  await expect(dialog.getByTestId("reference-thumb")).toHaveCount(2, { timeout: 15_000 });

  // Штрих кистью: нужен текст, «Убрать» не для закрашенного. Отмена — снова пусто.
  await mouseStroke(page, canvas);
  await expect(hint).toHaveText("Напишите, что сделать в закрашенном");
  await expect(remove).toBeDisabled();
  await dialog.getByTestId("brush-undo").click();
  await expect(hint).toContainText("закрасьте кистью");

  // Ластик стирает картинку: там шашечка, главная — «Убрать», текст не нужен. «Очистить» возвращает картинку.
  await dialog.getByRole("radio", { name: "Ластик" }).click();
  await mouseStroke(page, canvas);
  expect(await erasedAt(dialog, 0.5, 0.5)).toBe(true);
  expect(await erasedAt(dialog, 0.5, 0.15)).toBe(false);
  await expect(hint).toBeHidden();
  await expect(remove).toBeEnabled();
  await expect(remove).toContainText(String(removePrice));
  await expect(run).toBeDisabled();
  await dialog.getByTestId("brush-clear").click();
  await expect(dialog.getByTestId("brush-undo")).toBeDisabled();
  expect(await erasedAt(dialog, 0.5, 0.5)).toBe(false);

  // Обе зоны: стёрто сверху, закрашено посередине. Каждая кнопка — по своей.
  await mouseStroke(page, canvas, 0.25);
  await dialog.getByRole("radio", { name: "Кисть" }).click();
  await mouseStroke(page, canvas, 0.6);
  await expect(hint).toContainText("«Убрать» — для стёртого, «Изменить» — для закрашенного");
  await expect(remove).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath("brush-desktop.png") });

  // «Убрать» уходит, окно остаётся с закрашенным; стёртое возвращается, «Отменить» его уже не трогает.
  await remove.click();
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeVisible();
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - removePrice);
  await expect(remove).toBeDisabled();
  expect(await erasedAt(dialog, 0.5, 0.25)).toBe(false);
  await expect(hint).toHaveText("Напишите, что сделать в закрашенном");
  await expect(dialog.getByTestId("brush-undo")).toBeDisabled();

  await dialog.getByLabel("Что сделать", { exact: true }).fill(EDIT);
  await expect(run).toBeEnabled();
  await expect(run).toContainText(String(price));

  await run.click();
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - removePrice - price);

  // По новому варианту от «Убрать» и «Изменить» и оригинал; панель промпта — с тем же числом вариантов и референсами.
  await page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByTestId("card-ready")).toHaveCount(3, { timeout: 15_000 });
  const bar = page.getByTestId("prompt-bar");
  await expect(bar.getByTestId("variant-count")).toHaveText("1/4");
  await expect(bar.getByTestId("reference-thumb")).toHaveCount(2);

  // У правки кистью «Повторить» нет: ещё вариант — «Править кистью» на ней самой или на исходной.
  await page.goto(`/r/${await brushEditResult(page)}`);
  await expect(page.getByTestId("viewer-brush-edit")).toBeVisible();
  await expect(page.getByRole("button", { name: "Повторить", exact: true })).toHaveCount(0);
});

/** Готовая правка кистью из ленты. */
async function brushEditResult(page: Page) {
  const feed = feedPageSchema.parse(await (await page.request.get("/api/feed")).json());
  const edit = feed.items.find((item) => item.kind === "image" && item.brushEdit && item.status === "ready");
  expect(edit, "в ленте есть готовая правка кистью").toBeDefined();
  return edit!.id;
}

test("телефон: «Ещё» → «Править кистью», ластик пальцем стирает картинку, «Убрать» без текста и без прокрутки @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "brush-phone");
  const { catalog, balance } = await bootstrap(page);
  const price = expectedPrice(catalog, "", { action: "remove" });
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Править кистью" }).click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  await animationsSettled(page);

  await dialog.getByRole("radio", { name: "Ластик" }).tap();
  await touchStroke(page, dialog.getByTestId("brush-canvas"));
  expect(await erasedAt(dialog, 0.5, 0.5)).toBe(true);
  await expect(dialog.getByTestId("brush-hint")).toBeHidden();
  // Штрих не листает и не закрывает просмотр.
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  // Настройки на узком экране: выбор модели — шторкой по касанию.
  await dialog.getByTestId("brush-model").tap();
  const sheet = page.getByRole("dialog", { name: "Модель" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: /GPT Image 2\.6 Sunburst/ }).first().tap();
  await expect(sheet).toBeHidden();
  await expect(dialog).toBeVisible();
  // «Назад» при открытой шторке закрывает её, а окно кисти и стёртое остаются.
  await dialog.getByTestId("brush-model").tap();
  await expect(sheet).toBeVisible();
  await historyBack(page);
  await expect(sheet).toBeHidden();
  await expect(dialog).toBeVisible();
  expect(await erasedAt(dialog, 0.5, 0.5)).toBe(true);
  const remove = dialog.getByTestId("brush-remove");
  await expectReachable(page, remove);
  await expect(remove).toContainText(String(price));
  await expect(dialog.getByTestId("brush-run")).toBeDisabled();
  // «Выделить» и «Стереть / Вернуть» — значками во втором ряду, цели ≥ 44 px, без прокрутки вбок.
  for (const target of [dialog.getByTestId("brush-select"), dialog.getByRole("radio", { name: "Стереть" }), dialog.getByRole("radio", { name: "Вернуть" })]) {
    const size = (await target.boundingBox())!;
    expect(Math.min(size.width, size.height), await target.evaluate((el) => el.getAttribute("aria-label") ?? el.textContent)).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // Ряды не наезжают: инструменты и «Отменить / Очистить» — первым рядом, «Выделить», «Стереть / Вернуть» и размер — вторым.
  const bottomOf = async (target: Locator) => {
    const b = (await target.boundingBox())!;
    return { top: b.y, bottom: b.y + b.height };
  };
  const first = await Promise.all([dialog.getByTestId("brush-tools"), dialog.getByTestId("brush-undo"), dialog.getByTestId("brush-clear")].map(bottomOf));
  const second = await Promise.all([dialog.getByTestId("brush-select"), dialog.getByTestId("brush-mark"), dialog.getByTestId("brush-size")].map(bottomOf));
  expect(Math.min(...second.map((r) => r.top))).toBeGreaterThanOrEqual(Math.max(...first.map((r) => r.bottom)));
  for (const t of [dialog.getByTestId("brush-undo"), dialog.getByTestId("brush-clear")]) expect((await bottomOf(t)).top).toBeLessThan(first[0]!.bottom);
  await dialog.locator(".brush__panel").evaluate((panel) => (panel.scrollTop = 0));
  await page.screenshot({ path: test.info().outputPath("brush-phone-tools.png") });
  await page.screenshot({ path: test.info().outputPath("brush-phone.png") });
  await remove.tap();
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - price);
  // Системная «Назад» в окне кисти закрывает только окно, просмотр остаётся.
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Править кистью" }).click();
  await expect(dialog).toBeVisible();
  await historyBack(page);
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  await page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByTestId("card-ready")).toHaveCount(3, { timeout: 15_000 });
  // У правки кистью «Повторить» нет и на телефоне.
  await page.goto(`/r/${await brushEditResult(page)}`);
  await expect(page.getByTestId("viewer-more")).toBeVisible();
  await expect(page.getByRole("button", { name: "Повторить", exact: true })).toHaveCount(0);
});

/** Сколько закрашенных точек на холсте кисти. */
const paintedPixels = (dialog: Locator) =>
  dialog.getByTestId("brush-canvas").evaluate((canvas: HTMLCanvasElement) => {
    const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) count++;
    return count;
  });

test("окно кисти: стрелки не листают просмотр, смена ширины окна не стирает штрихи", async ({ page }) => {
  const unique = `brush-keys-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 2, prompt: SOURCE }) });
  expect(response.status()).toBe(201);
  const ids = ((await response.json()) as { results: { id: string }[] }).results.map((result) => result.id);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
  const viewed = ids[0]!;
  await page.goto(`/r/${viewed}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await expect(page.getByRole("button", { name: /Предыдущий|Следующий/ }).and(page.locator(":enabled"))).toHaveCount(1);

  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByTestId("brush-edit");
  await mouseStroke(page, dialog.getByTestId("brush-canvas"));
  await expect.poll(() => paintedPixels(dialog)).toBeGreaterThan(0);
  for (const key of ["ArrowRight", "ArrowLeft"]) await page.keyboard.press(key);
  await expect(page).toHaveURL(new RegExp(`/r/${viewed}`));
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("brush-undo")).toBeEnabled();

  // Кадр сменил размер при той же ширине: холсты по новому размеру, картинка и штрихи на месте.
  const frame = dialog.locator(".brush__frame");
  const before = (await frame.boundingBox())!;
  await frame.evaluate((element: HTMLElement) => (element.style.aspectRatio = "1 / 1.25"));
  await expect.poll(async () => (await frame.boundingBox())!.height).toBeGreaterThan(before.height + 10);
  expect((await frame.boundingBox())!.width).toBeCloseTo(before.width, 0);
  await expect.poll(() => dialog.getByTestId("brush-canvas").evaluate((canvas: HTMLCanvasElement) => canvas.height / canvas.width)).toBeCloseTo(1.25, 1);
  await expect.poll(() => paintedPixels(dialog)).toBeGreaterThan(0);
  expect(await erasedAt(dialog, 0.5, 0.5)).toBe(false);
  expect(await dialog.getByTestId("brush-picture").evaluate((canvas: HTMLCanvasElement) => canvas.getContext("2d")!.getImageData(canvas.width >> 1, canvas.height >> 3, 1, 1).data[3])).toBe(255);

  // Смена вида не уводит фокус из поля: набор продолжается.
  const prompt = dialog.getByLabel("Что сделать", { exact: true });
  await prompt.click();
  await page.keyboard.type("Шапка");
  await page.setViewportSize({ width: 650, height: 800 });
  await expect(page.locator(".viewer--phone")).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(prompt).toBeFocused();
  await page.keyboard.type(" красная");
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator(".viewer--phone")).toBeHidden();
  await expect(prompt).toBeFocused();
  await page.keyboard.type("!");
  await expect(prompt).toHaveValue("Шапка красная!");
  await expect(dialog.getByTestId("brush-undo")).toBeEnabled();
  await expect.poll(() => paintedPixels(dialog)).toBeGreaterThan(0);
});

test("окно кисти на компьютере: «Назад» закрывает только окно; пока правка уходит, ни «Назад», ни Escape его не закрывают; Tab не уходит под окно", async ({ page }) => {
  const source = await readyImage(page, "brush-back");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/edits", async (route) => {
    await answered;
    await route.continue();
  });

  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await mouseStroke(page, dialog.getByTestId("brush-canvas"));
  await dialog.getByLabel("Что сделать", { exact: true }).fill(EDIT);
  await expectFocusStaysAbove(page);

  const sending = page.waitForRequest("**/api/edits");
  await dialog.getByTestId("brush-run").click();
  await sending;
  await page.keyboard.press("Escape");
  await historyBack(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("brush-close")).toBeDisabled();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  answer();
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();

  // Окно закрылось само — его запись снята, следующая «Назад» не съестся впустую.
  await expect.poll(() => page.evaluate(() => (history.state as Record<string, unknown> | null)?.brushEdit === true)).toBe(false);

  // Без правок «Назад» закрывает окно сразу, а не просмотр; записи окна в истории не остаётся.
  await page.getByTestId("viewer-brush-edit").click();
  await expect(dialog).toBeVisible();
  await historyBack(page);
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  expect(await page.evaluate(() => (history.state as Record<string, unknown> | null)?.brushEdit === true)).toBe(false);

  // Со штрихом «Назад» сначала спрашивает; «Выбросить» закрывает окно и снимает запись в истории.
  await page.getByTestId("viewer-brush-edit").click();
  await mouseStroke(page, dialog.getByTestId("brush-canvas"));
  await historyBack(page);
  const question = page.getByRole("dialog", { name: "Выбросить правку?" });
  await expect(question).toBeVisible();
  await expect(dialog).toBeVisible();
  await question.getByTestId("brush-discard").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  await expect.poll(() => page.evaluate(() => (history.state as Record<string, unknown> | null)?.brushEdit === true)).toBe(false);
});

test("окно кисти на компьютере: «Назад» сначала закрывает открытое меню; пока правка уходит, штрих и текст не принимаются и не пропадают", async ({ page }) => {
  const source = await readyImage(page, "brush-menu");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();

  // У выбора модели на компьютере и у «+» нет своей записи в истории: «Назад» закрывает меню, окно остаётся.
  await dialog.getByTestId("brush-model").click();
  const models = dialog.getByRole("dialog", { name: "Модель" });
  await expect(models).toBeVisible();
  await historyBack(page);
  await expect(models).toBeHidden();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Добавить референс" }).click();
  const add = page.getByRole("menu", { name: "Добавить референс" });
  await expect(add).toBeVisible();
  await historyBack(page);
  await expect(add).toBeHidden();
  await expect(dialog).toBeVisible();

  // Обе зоны: «Убрать» уходит и ждёт ответа. Новый штрих и слова в это время не принимаются — ответ не сотрёт их молча.
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/edits", async (route) => {
    await answered;
    await route.continue();
  });
  const canvas = dialog.getByTestId("brush-canvas");
  await dialog.getByRole("radio", { name: "Ластик" }).click();
  await mouseStroke(page, canvas, 0.25);
  await dialog.getByRole("radio", { name: "Кисть" }).click();
  await mouseStroke(page, canvas, 0.6);
  const prompt = dialog.getByLabel("Что сделать", { exact: true });
  await prompt.fill("Шапка");
  const painted = await paintedPixels(dialog);
  const sending = page.waitForRequest("**/api/edits");
  await dialog.getByTestId("brush-remove").click();
  await sending;
  await mouseStroke(page, canvas, 0.85);
  expect(await paintedPixels(dialog)).toBe(painted);
  await prompt.click();
  await page.keyboard.type(" красная");
  await expect(prompt).toHaveValue("Шапка");
  // Картинка из буфера и перетащенный файл тоже не встают в набор: в ушедшую правку они не попадут.
  const file = [...(await picture("#36c")).buffer];
  await prompt.evaluate((field, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "paste.png", { type: "image/png" }));
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, file);
  await dialog.evaluate((root, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "drop.png", { type: "image/png" }));
    for (const type of ["dragenter", "dragover", "drop"]) root.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, file);
  await expect(dialog.getByTestId("reference-thumb")).toHaveCount(0);

  answer();
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeVisible();
  await expect(prompt).toHaveValue("Шапка");
  expect(await paintedPixels(dialog)).toBeGreaterThan(0);
  await expect(dialog.getByTestId("brush-run")).toBeEnabled();
  await expect(dialog.getByTestId("reference-thumb")).toHaveCount(0);
});

// Пометки в «Править кистью» (specs/022-brush-notes): стрелка, рамка и подпись уходят нейросети с «Изменить».
// Что модель получает (копия с пометками, запрос, область правки) — в unit и integration тестах.

type SentNote = { kind: string; color: string; text?: string };
type EditBody = { annotations?: SentNote[]; keepRest: boolean; expectedPrice: number; prompt: string; notesOnly?: boolean };

/** Протянуть мышью по картинке в окне: точки — доли её ширины и высоты. */
async function mouseDrag(page: Page, target: Locator, from: [number, number], to: [number, number]) {
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 });
  await page.mouse.up();
}

test("кисть с пометками на компьютере: стрелка, рамка и подпись, общие «Отменить» и «Очистить», цена до запуска, пометки уходят с «Изменить»", async ({ page }) => {
  const source = await readyImage(page, "brush-notes");
  const { catalog, balance } = await bootstrap(page);
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  const canvas = dialog.getByTestId("brush-canvas");
  const run = dialog.getByTestId("brush-run");
  const hint = dialog.getByTestId("brush-hint");
  const keepRest = dialog.getByTestId("brush-keep-rest");
  const undo = dialog.getByTestId("brush-undo");

  // Только стрелка — правится вся картинка: «Сохранить остальное» недоступна, сказано почему.
  await dialog.getByRole("radio", { name: "Стрелка" }).click();
  const layer = dialog.getByTestId("annotation-layer");
  await expect(layer).toBeVisible();
  await mouseDrag(page, canvas, [0.15, 0.3], [0.45, 0.3]);
  await expect(layer.getByTestId("annotation-note-arrow")).toHaveCount(1);
  await expect(hint).toHaveText("Можно не писать, что сделать: нейросеть сделает, что показано пометками");
  await expect(keepRest).toBeDisabled();
  await expect(dialog.getByTestId("brush-notes-only")).not.toBeChecked();
  await expect(dialog.getByTestId("brush-whole")).toBeVisible();

  // Рамка жёлтая — область правки есть: галочка снова доступна. «Отменить» убирает рамку, рисуем снова.
  await dialog.getByRole("radio", { name: "Рамка" }).click();
  await dialog.getByTestId("annotation-color-yellow").click();
  await mouseDrag(page, canvas, [0.55, 0.2], [0.85, 0.6]);
  await expect(layer.getByTestId("annotation-note-rect")).toHaveCount(1);
  await expect(keepRest).toBeEnabled();
  await expect(keepRest).toBeChecked();
  await expect(dialog.getByTestId("brush-whole")).toBeHidden();
  await undo.click();
  await expect(layer.getByTestId("annotation-note-rect")).toHaveCount(0);
  await mouseDrag(page, canvas, [0.55, 0.2], [0.85, 0.6]);

  // Подпись: нажать — пишем сразу; Escape снимает выбор, окно остаётся.
  await dialog.getByRole("radio", { name: "Текст" }).click();
  // Шрифт подписей грузится при выборе «Текста» — до него нажатие подпись не ставит.
  await expect(dialog.getByTestId("annotation-hint")).toHaveText("Нажмите на картинку там, где нужна подпись");
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.8);
  const label = dialog.getByTestId("annotation-text");
  await expect(label).toBeFocused();
  await page.keyboard.type("сюда шляпу");
  await page.keyboard.press("Escape");
  await expect(label).toBeHidden();
  await expect(dialog).toBeVisible();

  // Кисть: штрихов нет — «Отменить» отменяет последнее с пометками (подпись). Штрих кистью отменяется первым.
  await dialog.getByRole("radio", { name: "Кисть" }).click();
  await expect(dialog.getByTestId("annotation-view")).toBeVisible();
  await mouseStroke(page, canvas, 0.45);
  await undo.click();
  // Горизонтальная стрелка — линия без высоты, Playwright считает её невидимой: проверяем, что пометки на месте.
  await expect(dialog.getByTestId("annotation-view").locator("path")).not.toHaveCount(0);
  expect(await paintedPixels(dialog)).toBe(0);
  await undo.click();
  await dialog.getByRole("radio", { name: "Текст" }).click();
  await expect(layer.getByTestId("annotation-note-text")).toHaveCount(0);
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.8);
  await page.keyboard.type("сюда шляпу");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: test.info().outputPath("brush-notes-desktop.png") });

  // С пометками текст не обязателен; цена — на кнопке до запуска, та же, что посчитает сервер с пометками.
  await expect(run).toBeEnabled();
  await dialog.getByLabel("Что сделать", { exact: true }).fill(EDIT);
  await expect(run).toBeEnabled();
  const shown = await run.textContent();
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/edits") && r.method() === "POST");
  await run.click();
  const body = (await sent).postDataJSON() as EditBody;
  expect(body.annotations!.map((n) => [n.kind, n.color])).toEqual([
    ["arrow", "red"],
    ["rect", "yellow"],
    ["text", "yellow"],
  ]);
  expect(body.annotations![2]!.text).toBe("сюда шляпу");
  expect(body.keepRest).toBe(true);
  expect(body).not.toHaveProperty("notesOnly");
  const price = editPriceOf(
    { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 2, prompt: EDIT, notes: body.annotations as never, source: { width: 128, height: 128 } },
    catalog.markup,
    catalog.priceTable,
    catalog.models,
  )!;
  expect(body.expectedPrice).toBe(price);
  expect(shown).toContain(String(price));
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - price);
});

test("телефон: пометки касаниями — рамка и подпись, инструменты значками, цели ≥ 44 px, без прокрутки вбок @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "brush-notes-phone");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Править кистью" }).click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  await animationsSettled(page);

  // Рамка пальцем.
  await dialog.getByRole("radio", { name: "Рамка" }).tap();
  const layer = dialog.getByTestId("annotation-layer");
  await expect(layer).toBeVisible();
  const box = (await layer.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: box.x + box.width * (0.25 + (0.4 * i) / 6), y: box.y + box.height * (0.25 + (0.4 * i) / 6), id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(layer.getByTestId("annotation-note-rect")).toHaveCount(1);
  // Жест по картинке не листает и не закрывает просмотр.
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));

  // Подпись касанием.
  // Касание сразу после жеста под нагрузкой иногда теряется в эмуляторе — повторить, пока инструмент не включится.
  const textTool = dialog.getByRole("radio", { name: "Текст" });
  await expect(async () => {
    await textTool.tap();
    await expect(textTool).toHaveAttribute("aria-checked", "true", { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(dialog.getByTestId("annotation-hint")).toHaveText("Нажмите на картинку там, где нужна подпись");
  await page.touchscreen.tap(box.x + box.width * 0.1, box.y + box.height * 0.85);
  const label = dialog.getByTestId("annotation-text");
  await expect(label).toBeVisible();
  await label.fill("Сюда");
  await expect(layer.getByTestId("annotation-note-text").locator("path")).toHaveCount(2);

  for (const target of [
    dialog.getByRole("radio", { name: "Кисть" }),
    dialog.getByRole("radio", { name: "Стрелка" }),
    dialog.getByTestId("annotation-color-red"),
    dialog.getByTestId("annotation-delete"),
    dialog.getByTestId("brush-undo"),
    dialog.getByTestId("brush-clear"),
  ]) {
    const size = (await target.boundingBox())!;
    expect(Math.min(size.width, size.height), await target.evaluate((el) => el.getAttribute("aria-label") ?? el.textContent)).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: test.info().outputPath("brush-notes-phone.png") });

  // Без текста, одной картинкой с пометками: галочка касанием.
  // Галочка — в прокрутке панели под «Что сделать», как «Сохранить остальное»; кнопки запуска закреплены внизу.
  const notesOnly = dialog.getByTestId("brush-notes-only");
  await notesOnly.scrollIntoViewIfNeeded();
  await expectReachable(page, notesOnly);
  await notesOnly.tap();
  await expect(notesOnly).toBeChecked();
  await page.screenshot({ path: test.info().outputPath("brush-notes-only-phone.png") });
  const run = dialog.getByTestId("brush-run");
  await expectReachable(page, run);
  await expect(run).toBeEnabled();
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/edits") && r.method() === "POST");
  await run.tap();
  const body = (await sent).postDataJSON() as EditBody;
  expect(body.annotations!.map((n) => n.kind)).toEqual(["rect", "text"]);
  expect(body.annotations![1]!.text).toBe("Сюда");
  expect(body).toMatchObject({ prompt: "", notesOnly: true });
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();
});

test("кисть на компьютере: только стрелка, без текста, «Только картинка с пометками» — цена на кнопке равна списанию", async ({ page }) => {
  const source = await readyImage(page, "brush-notes-only");
  const { catalog, balance } = await bootstrap(page);
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  const canvas = dialog.getByTestId("brush-canvas");
  const run = dialog.getByTestId("brush-run");
  const notesOnly = dialog.getByTestId("brush-notes-only");

  // Без пометок галочки нет, и без текста «Изменить» выключено.
  await expect(notesOnly).toHaveCount(0);
  await mouseStroke(page, canvas, 0.5);
  await expect(run).toBeDisabled();
  await expect(notesOnly).toHaveCount(0);
  await dialog.getByTestId("brush-clear").click();

  await dialog.getByRole("radio", { name: "Стрелка" }).click();
  await mouseDrag(page, canvas, [0.2, 0.7], [0.5, 0.4]);
  await expect(dialog.getByTestId("annotation-layer").getByTestId("annotation-note-arrow")).toHaveCount(1);
  await expect(run).toBeEnabled();
  await notesOnly.click();
  await expect(notesOnly).toBeChecked();
  const shown = await run.textContent();
  await page.screenshot({ path: test.info().outputPath("brush-notes-only-desktop.png") });
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/edits") && r.method() === "POST");
  await run.click();
  const body = (await sent).postDataJSON() as EditBody;
  expect(body).toMatchObject({ prompt: "", notesOnly: true });
  const price = editPriceOf(
    { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 2, prompt: "", notes: body.annotations as never, notesOnly: true, source: { width: 128, height: 128 } },
    catalog.markup,
    catalog.priceTable,
    catalog.models,
  )!;
  expect(body.expectedPrice).toBe(price);
  expect(shown).toContain(String(price));
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - price);
});

test("кисть на компьютере без выделения: по одному тексту правится вся картинка — сказано, галочка выключена, «Убрать» недоступно, цена на кнопке равна списанию", async ({ page }) => {
  const source = await readyImage(page, "brush-whole");
  const { catalog, balance } = await bootstrap(page);
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  const run = dialog.getByTestId("brush-run");
  const keepRest = dialog.getByTestId("brush-keep-rest");
  const whole = dialog.getByTestId("brush-whole");

  await expect(run).toBeDisabled();
  await dialog.getByLabel("Что сделать", { exact: true }).fill("Сделайте ночь");
  await expect(run).toBeEnabled();
  await expect(dialog.getByTestId("brush-remove")).toBeDisabled();
  await expect(whole).toContainText("Ничего не выделено — изменится вся картинка");
  await expect(keepRest).toBeDisabled();
  await expect(keepRest).not.toBeChecked();
  const price = editPriceOf(
    { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", count: 2, prompt: "Сделайте ночь", whole: true, source: { width: 128, height: 128 } },
    catalog.markup,
    catalog.priceTable,
    catalog.models,
  )!;
  await expect(run).toContainText(String(price));
  await page.screenshot({ path: test.info().outputPath("brush-whole-desktop.png") });

  const sent = page.waitForRequest((r) => r.url().endsWith("/api/edits") && r.method() === "POST");
  await run.click();
  const body = (await sent).postDataJSON() as EditBody;
  expect(body).toMatchObject({ prompt: "Сделайте ночь", keepRest: false, expectedPrice: price });
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await bootstrap(page)).balance).toBe(balance - price);
});

/** Закрашено ли красным в окне в точке (доли). */
const paintedAt = (dialog: Locator, x: number, y: number) =>
  dialog.getByTestId("brush-canvas").evaluate(
    (canvas: HTMLCanvasElement, [px, py]) => canvas.getContext("2d")!.getImageData(Math.round(canvas.width * px!), Math.round(canvas.height * py!), 1, 1).data[3]! > 0,
    [x, y],
  );

test("кисть на компьютере: «Выделить» — небо одним нажатием, «Снять» подчищает, ластик стирает; маска уходит с «Изменить»", async ({ page }) => {
  const source = await readyImage(page, "brush-areas");
  // Выделение неба — подделка: верхняя треть (белое — выделено).
  const sky = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#000";
    g.fillRect(0, 0, 256, 256);
    g.fillStyle = "#fff";
    g.fillRect(0, 0, 256, 100);
    return canvas.toDataURL("image/png");
  });
  const calls: string[] = [];
  // Ответ про небо держим, пока тест не отпустит: видно, что делает окно, пока выделение считается.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/image-masks", async (route) => {
    const { area } = route.request().postDataJSON() as { area: string };
    calls.push(area);
    await gate;
    const mask = { id: "00000000-0000-4000-8000-0000000000a1", area, status: "ready", share: 0.39, url: sky, width: 256, height: 256 };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ mask }) });
  });

  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  const select = dialog.getByTestId("brush-select");
  const status = dialog.getByTestId("brush-area-status");

  // Пока небо считается — строка с тем, что ищем, а правка не уходит: ничего ещё не закрашено, и ушла бы правка всей картинки.
  await select.click();
  await expect(dialog.getByTestId("brush-select-menu").getByRole("menuitem")).toHaveText([/Небо/]);
  await dialog.getByTestId("brush-select-menu-sky").click();
  await expect(status).toHaveText("Ищу небо…");
  const prompt = dialog.getByLabel("Что сделать", { exact: true });
  await prompt.fill(EDIT);
  await expect(dialog.getByTestId("brush-run")).toBeDisabled();
  await expect(dialog.getByTestId("brush-remove")).toBeDisabled();
  await expect(dialog.getByTestId("brush-blocker")).toHaveText("Дождитесь выделения");
  // Передумал: «Отменить» отменяет выбор, правка снова доступна; пришедшая маска уже не ложится.
  await dialog.getByTestId("brush-undo").click();
  await expect(status).toBeHidden();
  await expect(dialog.getByTestId("brush-run")).toBeEnabled();
  const answered = page.waitForResponse("**/api/image-masks");
  release();
  await answered;
  await expect(dialog.getByTestId("brush-undo")).toBeDisabled();
  expect(await paintedAt(dialog, 0.5, 0.15)).toBe(false);
  await prompt.fill("");

  // Снова «Небо»: маска уже есть, небо сразу красное, как закрашенное кистью.
  await select.click();
  await dialog.getByTestId("brush-select-menu-sky").click();
  await expect(status).toContainText("Готово. Лишнее — нажмите «Снять»");
  expect(await paintedAt(dialog, 0.5, 0.15)).toBe(true);
  expect(await paintedAt(dialog, 0.5, 0.8)).toBe(false);
  await expect(dialog.getByTestId("brush-hint")).toHaveText("Напишите, что сделать в закрашенном");

  // «Снять»: штрих стирает красное поперёк нижней части неба, картинка не стирается; выше штриха небо осталось.
  await dialog.getByRole("radio", { name: "Снять" }).click();
  await mouseStroke(page, dialog.getByTestId("brush-canvas"), 0.3);
  expect(await paintedAt(dialog, 0.5, 0.3)).toBe(false);
  expect(await erasedAt(dialog, 0.5, 0.3)).toBe(false);
  expect(await paintedAt(dialog, 0.5, 0.1)).toBe(true);
  await expect(status).toBeHidden();

  // Докрасим ещё штрих внизу (вне неба), чтобы после стирания неба ластиком оставались и закрашенная, и стёртая зоны.
  await dialog.getByRole("radio", { name: "Закрасить" }).click();
  await mouseStroke(page, dialog.getByTestId("brush-canvas"), 0.7);
  expect(await paintedAt(dialog, 0.5, 0.7)).toBe(true);

  // Ластик — снова «Стереть» (подчистка не переходит); «Небо» — стирает небо, файл маски тот же (повторного запроса нет).
  await dialog.getByRole("radio", { name: "Ластик" }).click();
  await expect(dialog.getByRole("radio", { name: "Стереть" })).toHaveAttribute("aria-checked", "true");
  await select.click();
  await dialog.getByTestId("brush-select-menu-sky").click();
  await expect(status).toContainText("Готово. Лишнее — нажмите «Вернуть»");
  expect(await erasedAt(dialog, 0.5, 0.1)).toBe(true);
  expect(await erasedAt(dialog, 0.5, 0.8)).toBe(false);
  expect(calls).toEqual(["sky"]);
  await expect(dialog.getByTestId("brush-hint")).toContainText("«Убрать» — для стёртого, «Изменить» — для закрашенного");
  await page.screenshot({ path: test.info().outputPath("brush-areas-desktop.png") });

  // «Изменить» уходит с маской закрашенного: штрих внизу — да, снятое и пустой низ — нет.
  await dialog.getByLabel("Что сделать", { exact: true }).fill(EDIT);
  const sent = page.waitForRequest((r) => r.url().endsWith("/api/edits") && r.method() === "POST");
  await dialog.getByTestId("brush-run").click();
  const { mask } = (await sent).postDataJSON() as { mask: string };
  const white = await page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const g = canvas.getContext("2d")!;
    g.drawImage(image, 0, 0);
    const at = (x: number, y: number) => g.getImageData(Math.round(canvas.width * x), Math.round(canvas.height * y), 1, 1).data[3]! >= 128;
    return { paintedStroke: at(0.5, 0.7), cleared: at(0.5, 0.3), emptyBottom: at(0.5, 0.95) };
  }, mask);
  expect(white).toEqual({ paintedStroke: true, cleared: false, emptyBottom: false });
  await expect(page.locator(".yk-toast")).toContainText("Меняем — результат появится в ленте");
});

test("кисть на компьютере: «Выделить» — неба нет, сказано вручную и кнопка выключается", async ({ page }) => {
  const source = await readyImage(page, "brush-no-sky");
  await page.route("**/api/image-masks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ mask: { id: "00000000-0000-4000-8000-0000000000a1", area: "sky", status: "empty", share: 0, width: 256, height: 256 } }),
    });
  });

  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-brush-edit").click();
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  await expect(dialog).toBeVisible();
  const select = dialog.getByTestId("brush-select");
  await select.click();
  await dialog.getByTestId("brush-select-menu-sky").click();
  await expect(dialog.getByTestId("brush-area-status")).toHaveText("Неба на этой картинке не нашлось. Закрасьте кистью, что изменить");
  await expect(dialog.getByTestId("brush-undo")).toBeDisabled();
  await expect(select).toBeDisabled();
});

test("кисть на компьютере: пустая закрывается сразу; с мазком, текстом или пометкой — «Выбросить правку?» и предупреждение beforeunload", async ({ page }) => {
  const source = await readyImage(page, "brush-discard");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const dialog = page.getByRole("dialog", { name: "Править кистью" });
  const question = page.getByRole("dialog", { name: "Выбросить правку?" });
  const beforeUnloadPrevented = () =>
    page.evaluate(() => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    });

  // Пустая кисть: крестик и Escape закрывают сразу, beforeunload не мешает.
  await page.getByTestId("viewer-brush-edit").click();
  await expect(dialog).toBeVisible();
  expect(await beforeUnloadPrevented()).toBe(false);
  await dialog.getByTestId("brush-close").click();
  await expect(dialog).toBeHidden();
  await expect(question).toHaveCount(0);

  await page.getByTestId("viewer-brush-edit").click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(question).toHaveCount(0);

  // С мазком: beforeunload срабатывает; крестик, Escape и «Назад» спрашивают; «Остаться» и Escape в вопросе сохраняют разметку.
  await page.getByTestId("viewer-brush-edit").click();
  await mouseStroke(page, dialog.getByTestId("brush-canvas"));
  await expect.poll(() => paintedPixels(dialog)).toBeGreaterThan(0);
  expect(await beforeUnloadPrevented()).toBe(true);

  await dialog.getByTestId("brush-close").click();
  await expect(question).toBeVisible();
  await expect(question.getByTestId("brush-discard-stay")).toBeFocused();
  await question.getByTestId("brush-discard-stay").click();
  await expect(question).toBeHidden();
  await expect(dialog).toBeVisible();
  expect(await paintedPixels(dialog)).toBeGreaterThan(0);

  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await expect(dialog).toBeVisible();

  await historyBack(page);
  await expect(question).toBeVisible();
  await historyBack(page);
  await expect(question).toBeHidden();
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await question.getByTestId("brush-discard").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  expect(await beforeUnloadPrevented()).toBe(false);

  // Только текст промпта (без мазка) — тоже спрашивает.
  await page.getByTestId("viewer-brush-edit").click();
  await dialog.getByLabel("Что сделать", { exact: true }).fill("Сделайте закат");
  expect(await beforeUnloadPrevented()).toBe(true);
  await dialog.getByTestId("brush-close").click();
  await expect(question).toBeVisible();
  await question.getByTestId("brush-discard").click();
  await expect(dialog).toBeHidden();

  // С пометкой: первый Escape снимает выделение стрелки, второй — открывает вопрос.
  await page.getByTestId("viewer-brush-edit").click();
  await dialog.getByRole("radio", { name: "Стрелка" }).click();
  await mouseDrag(page, dialog.getByTestId("brush-canvas"), [0.2, 0.3], [0.5, 0.3]);
  await expect(dialog.getByTestId("annotation-layer").getByTestId("annotation-note-arrow")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await question.getByTestId("brush-discard").click();
  await expect(dialog).toBeHidden();
});
