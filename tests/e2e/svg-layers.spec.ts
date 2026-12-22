import { expect, test, type Locator, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { animationsSettled, expectReachable } from "../helpers/viewer";

// «Слои» (редактор SVG по слоям) в просмотре: SVG-работа Nano Banana 3 (у подделки — tests/fixtures/svg/scene.svg),
// слой тянется мышью и пальцем, надпись меняется, «Сохранить» — новая работа в ленте. Вычистка, слои, правки и отмена —
// в unit, сохранение и отказы — в integration.

/** Готовая SVG-работа сцены 1024×768 в ленте нового пользователя. */
async function readySvg(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const body = launchBody({ modelId: "nano-banana-3", quality: undefined, resolution: "1K", aspect: "4:3", count: 1, prompt: "Лесная сказка по слоям [fake:svg]" });
  const response = await page.request.post("/api/generations", { data: body });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

/** Точка рисунка 1024×768 на экране. */
async function scenePoint(canvas: Locator, x: number, y: number) {
  const box = (await canvas.boundingBox())!;
  return { x: box.x + (box.width * x) / 1024, y: box.y + (box.height * y) / 768 };
}

/** Персонаж — картинка на весь холст под маской-эллипсом: виден только в середине. */
const HERO = { x: 512, y: 430 };
/** Мимо маски персонажа: здесь виден только фон, хотя картинка персонажа лежит и тут. */
const BESIDE_HERO = { x: 150, y: 500 };

/** Строка слоя — по глазу: у кнопки с названием подпись меняется («есть изменения»). */
const layerRow = (editor: Locator, name: string) => editor.getByTestId("layers-item").filter({ has: editor.page().locator(`[data-testid="layers-eye"][aria-label$="«${name}»"]`) });

test("слои на компьютере: сдвинуть персонажа, отменить и вернуть, поменять надпись, «Сохранить» — новая работа", async ({ page }) => {
  const source = await readySvg(page, "layers");
  await page.goto(`/r/${source}`);
  await page.getByTestId("viewer-layers").click();
  const editor = page.getByTestId("svg-layers");
  await expect(editor.getByTestId("layers-item")).toHaveCount(5);
  // Сверху — верхний слой.
  await expect(editor.getByTestId("layers-item").first()).toContainText("Атмосфера");
  const save = editor.getByTestId("layers-save");
  await expect(save).toBeDisabled();

  // Касание ловит слой по видимым пикселям: мимо маски персонажа — фон.
  await expect(editor.getByTestId("layers-stage")).toHaveAttribute("data-hit-maps", "ready");
  const canvas = editor.getByTestId("layers-canvas");
  const beside = await scenePoint(canvas, BESIDE_HERO.x, BESIDE_HERO.y);
  await page.mouse.click(beside.x, beside.y);
  await expect(layerRow(editor, "Фон")).toHaveAttribute("data-selected", "true");

  // Фон выбран касанием и виден везде, но тянется верхний видимый слой под курсором — персонаж.
  const start = await scenePoint(canvas, HERO.x, HERO.y);
  const hero = layerRow(editor, "Персонаж");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(start.x + i * 15, start.y);
  await page.mouse.up();
  await expect(hero).toHaveAttribute("data-selected", "true");
  await expect(hero.locator(".editor__dot")).toBeVisible();
  await expect(layerRow(editor, "Фон").locator(".editor__dot")).toHaveCount(0);
  // Рамка выбранного — по видимой части (эллипс маски), а не по картинке на весь холст.
  const box = (await editor.getByTestId("layers-box").boundingBox())!;
  const whole = (await canvas.boundingBox())!;
  expect(box.width).toBeLessThan(whole.width * 0.5);

  // Отмена и возврат: перетаскивание — один шаг.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(hero.locator(".editor__dot")).toHaveCount(0);
  await expect(save).toBeDisabled();
  await editor.getByTestId("layers-redo").click();
  await expect(hero.locator(".editor__dot")).toBeVisible();

  // Слой, выбранный в списке, тянется и из-под других: фон — за точку, где сверху персонаж.
  await editor.getByRole("button", { name: "Фон", exact: true }).click();
  const moved = { x: start.x + 90, y: start.y };
  await page.mouse.move(moved.x, moved.y);
  await page.mouse.down();
  for (let i = 1; i <= 4; i++) await page.mouse.move(moved.x, moved.y + i * 10);
  await page.mouse.up();
  await expect(layerRow(editor, "Фон").locator(".editor__dot")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(layerRow(editor, "Фон").locator(".editor__dot")).toHaveCount(0);
  await expect(hero.locator(".editor__dot")).toBeVisible();

  // Надпись: выбрать слой в списке и поменять строку.
  await editor.getByRole("button", { name: "Надписи", exact: true }).click();
  const title = editor.getByTestId("layers-text").first();
  await expect(title).toHaveValue("Лесная сказка");
  await title.fill("Зимняя сказка");
  await expect(canvas).toBeVisible();
  const liveTitle = await canvas.evaluate((host) => host.shadowRoot?.querySelector("text")?.textContent);
  expect(liveTitle).toBe("Зимняя сказка");

  // Escape с несохранённой правкой — сначала вопрос; «Остаться» — правка на месте.
  await page.keyboard.press("Escape");
  await page.getByTestId("layers-discard-stay").click();
  await expect(title).toHaveValue("Зимняя сказка");

  await page.screenshot({ path: test.info().outputPath("svg-layers-desktop.png") });
  await save.click();
  await expect(editor).toBeHidden();
  const toast = page.locator(".yk-toast");
  await expect(toast).toContainText("Сохранено в ленте");
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  await toast.getByRole("button", { name: "Открыть" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/r/${source}$`));
  await expect(page.getByTestId("viewer-crop-details")).toContainText("Слои");

  // В новой работе — правки, и только безопасное.
  const src = (await page.getByTestId("viewer-image").getAttribute("src"))!;
  const saved = await (await page.request.get(src)).text();
  expect(saved).toContain("Зимняя сказка");
  expect(saved).toMatch(/id="layer-character" mask="url\(#hero-mask\)" transform="translate\(\d/);
  await page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
});

test("телефон: «Ещё» → «Слои», персонаж пальцем, «Сохранить» без прокрутки @phone-only @phone", async ({ page }) => {
  const source = await readySvg(page, "layers-phone");
  await page.goto(`/r/${source}`);
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Слои", exact: true }).click();
  const editor = page.getByTestId("svg-layers");
  await expect(editor.getByTestId("layers-item")).toHaveCount(5);
  await animationsSettled(page);
  await expect(editor.getByTestId("layers-stage")).toHaveAttribute("data-hit-maps", "ready");

  // Настоящие касания: палец тянет персонажа, страница не листается и просмотр не закрывается.
  const start = await scenePoint(editor.getByTestId("layers-canvas"), HERO.x, HERO.y);
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: start.x + i * 8, y: start.y + i * 4, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const hero = layerRow(editor, "Персонаж");
  await expect(hero).toHaveAttribute("data-selected", "true");
  await expect(hero.locator(".editor__dot")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));

  const save = editor.getByTestId("layers-save");
  await expectReachable(page, save);
  await page.screenshot({ path: test.info().outputPath("svg-layers-phone.png") });
  await save.tap();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохранено в ленте");
});
