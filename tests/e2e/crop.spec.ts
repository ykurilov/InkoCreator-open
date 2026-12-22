import { expect, test, type Locator, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { animationsSettled, expectReachable } from "../helpers/viewer";

// Кадр (specs/016-image-crop) в «Редакторе» (specs/017-image-color): рамка в просмотре мышью и пальцем, пропорции,
// «Сохранить» — новая работа в ленте, исходная на месте. Размеры, границы и повтор кадра — в unit и integration тестах.

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Кот на подоконнике" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

const sizeOf = async (editor: Locator) => {
  const [width, height] = ((await editor.getByTestId("crop-size").textContent()) ?? "").match(/\d+/g)!.map(Number);
  return { width: width!, height: height! };
};

/** Тянуть элемент мышью на долю рамки. */
async function mouseDrag(page: Page, target: Locator, dx: number, dy: number) {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(x + (dx * i) / 6, y + (dy * i) / 6);
  await page.mouse.up();
}

/** Тянуть пальцем: настоящие касания, как на телефоне. */
async function touchDrag(page: Page, target: Locator, dx: number, dy: number) {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: x + (dx * i) / 6, y: y + (dy * i) / 6, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("кадр на компьютере: «Редактировать» → угол, пропорции, сдвиг, отмена Escape, «Сохранить» — новая работа", async ({ page }) => {
  const source = await readyImage(page, "crop");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);

  // Escape закрывает только редактор, просмотр остаётся. Кадр — своя вкладка редактора.
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));

  await page.getByTestId("viewer-edit").click();
  await expect(editor).toBeVisible();
  await editor.getByTestId("editor-tool-crop").click();
  await expect(editor.getByTestId("editor-tool-crop")).toHaveAttribute("aria-selected", "true");
  const save = editor.getByTestId("editor-save");
  const whole = await sizeOf(editor);
  // Рамка во всю картинку и цвет не тронут — сохранять нечего.
  await expect(save).toBeDisabled();

  const frame = editor.getByTestId("crop-box");
  const box = (await frame.boundingBox())!;
  await mouseDrag(page, editor.getByTestId("crop-handle-se"), -box.width * 0.4, -box.height * 0.2);
  const free = await sizeOf(editor);
  expect(free.width).toBeLessThan(whole.width * 0.7);
  expect(free.height).toBeLessThan(whole.height * 0.9);
  await expect(save).toBeEnabled();
  // У вкладки с изменениями — точка.
  await expect(editor.getByTestId("editor-tool-crop").locator(".editor__dot")).toBeVisible();

  await editor.getByTestId("crop-aspect-1:1").click();
  await expect(editor.getByTestId("crop-aspect-1:1")).toHaveAttribute("aria-pressed", "true");
  const square = await sizeOf(editor);
  expect(Math.abs(square.width - square.height)).toBeLessThanOrEqual(1);
  // Двигаем рамку целиком: размер тот же.
  await mouseDrag(page, frame, box.width * 0.1, box.height * 0.1);
  expect(await sizeOf(editor)).toEqual(square);

  await animationsSettled(page);
  await page.screenshot({ path: test.info().outputPath("crop-desktop.png") });
  await save.click();
  await expect(editor).toBeHidden();
  const toast = page.locator(".yk-toast");
  await expect(toast).toContainText("Сохраняю — правка уже в ленте");
  // Исходная открыта как была.
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
  await toast.getByRole("button", { name: "Открыть" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/r/${source}$`));
  const details = page.getByTestId("viewer-crop-details");
  await expect(details).toContainText("Кадрирование");
  await expect(page.getByTestId("viewer")).toContainText(`${square.width}×${square.height}`);
  await page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
});

test("телефон: «Ещё» → «Редактировать» → «Кадр», рамка пальцем, «Сохранить» без прокрутки @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "crop-phone");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Редактировать" }).click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await editor.getByTestId("editor-group-crop").tap();
  await animationsSettled(page);

  const whole = await sizeOf(editor);
  const box = (await editor.getByTestId("crop-box").boundingBox())!;
  await touchDrag(page, editor.getByTestId("crop-handle-nw"), box.width * 0.3, box.height * 0.3);
  const cropped = await sizeOf(editor);
  expect(cropped.width).toBeLessThan(whole.width * 0.8);
  expect(cropped.height).toBeLessThan(whole.height * 0.8);
  // Касание по рамке не листает и не закрывает просмотр.
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));

  const save = editor.getByTestId("editor-save");
  await expectReachable(page, save);
  await page.screenshot({ path: test.info().outputPath("crop-phone.png") });
  await save.tap();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохраняю — правка уже в ленте");
  await page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
});
