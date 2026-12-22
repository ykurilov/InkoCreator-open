import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import sharp from "sharp";

// «+» → «Создать карту персонажа»: четыре фото с компьютером → имя → карта собирается и встаёт в «Загруженные».
// Настоящее лицо — фото астронавта NASA на цветном фоне (общественное достояние); заливка без лица — отказ «нет лица».

const astronaut = readFileSync(new URL("../fixtures/images/astronaut.webp", import.meta.url));

const withFace = async (index: number) => ({
  name: `face-${index}.png`,
  mimeType: "image/png",
  buffer: await sharp({ create: { width: 1200, height: 1600, channels: 3, background: `#${(0x8aa0b0 + index * 0x0a0a0a).toString(16)}` } })
    .composite([{ input: astronaut, left: 344, top: 500 }])
    .png()
    .toBuffer(),
});

const blank = async () => ({
  name: "blank.png",
  mimeType: "image/png",
  buffer: await sharp({ create: { width: 1000, height: 1000, channels: 3, background: "#5b7fa6" } }).png().toBuffer(),
});

async function openSheetDialog(page: import("@playwright/test").Page) {
  await page.getByTestId("reference-add").click();
  await page.getByTestId("add-menu-sheet").click();
  await expect(page.getByTestId("sheet-dialog")).toBeVisible();
}

test("карта персонажа: четыре фото → карта собралась и лежит в «Загруженных»", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `sheet-${unique}@test.local`, balance: 100 } });
  await page.goto("/");
  await openSheetDialog(page);

  const build = page.getByTestId("sheet-build");
  await expect(build).toBeDisabled();
  await page.getByTestId("sheet-input").setInputFiles(await Promise.all([0, 1, 2, 3].map(withFace)));
  await expect(page.getByTestId("sheet-photo")).toHaveCount(4);
  // Без имени карту не собрать.
  await expect(build).toBeDisabled();
  await page.getByLabel("Чья карта").fill("Рио");
  await expect(build).toBeEnabled();
  await build.click();

  await expect(page.getByTestId("sheet-done")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("sheet-result")).toBeVisible();
  await page.getByRole("button", { name: "Готово" }).click();

  // Карта — среди загруженных, с пометкой.
  await page.getByTestId("reference-add").click();
  await page.getByTestId("add-menu-uploaded").click();
  await expect(page.getByTestId("sheet-badge")).toHaveCount(1);
  await page.getByTestId("sheet-badge").locator("xpath=ancestor::button").click();
  await page.getByRole("button", { name: /^Добавить 1/ }).click();
  await expect(page.getByTestId("reference-thumb")).toHaveCount(1);
});

test("карта персонажа: на фото нет лица — понятный отказ, фото подсвечено, замена — и карта собирается", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `sheet-noface-${unique}@test.local`, balance: 100 } });
  await page.goto("/");
  await openSheetDialog(page);

  await page.getByTestId("sheet-input").setInputFiles([await withFace(0), await withFace(1), await blank()]);
  await expect(page.getByTestId("sheet-photo")).toHaveCount(3);
  await page.getByLabel("Чья карта").fill("Рио");
  await page.getByTestId("sheet-build").click();
  await expect(page.getByTestId("sheet-error")).toContainText("не найдено лицо");

  // Убрали фото без лица — собирается.
  const faceless = page.locator(".sheet__tile--faceless");
  await expect(faceless).toHaveCount(1);
  await faceless.getByRole("button", { name: "Убрать фото" }).click();
  await expect(page.getByTestId("sheet-error")).toHaveCount(0);
  await page.getByTestId("sheet-build").click();
  await expect(page.getByTestId("sheet-done")).toBeVisible({ timeout: 30_000 });
});

test("карта персонажа: порядок фото — как выбраны, даже если первый файл грузится дольше", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `sheet-order-${unique}@test.local`, balance: 100 } });
  await page.goto("/");

  // Какой файл — какой референс; первый файл сервер отдаёт позже остальных.
  const fileOf = new Map<string, string>();
  await page.route("**/api/references", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const name = /filename="([^"]+)"/.exec(request.postDataBuffer()?.toString("latin1") ?? "")?.[1] ?? "";
    if (name === "face-0.png") await new Promise((resolve) => setTimeout(resolve, 1_500));
    const response = await route.fetch();
    fileOf.set(((await response.json()) as { id: string }).id, name);
    await route.fulfill({ response });
  });

  await openSheetDialog(page);
  await page.getByTestId("sheet-input").setInputFiles(await Promise.all([0, 1, 2].map(withFace)));
  await expect(page.getByTestId("sheet-photo")).toHaveCount(3);
  await page.getByLabel("Чья карта").fill("Рио");
  const sent = page.waitForRequest((request) => request.url().endsWith("/api/character-sheets") && request.method() === "POST");
  await page.getByTestId("sheet-build").click();
  const body = (await sent).postDataJSON() as { faceReferenceIds: string[]; bodyReferenceId: string };
  // Одинаковые по форме фото: «в рост» — первое выбранное, лица — следующие по порядку.
  expect(fileOf.get(body.bodyReferenceId)).toBe("face-0.png");
  expect(body.faceReferenceIds.map((id) => fileOf.get(id))).toEqual(["face-1.png", "face-2.png"]);
  await expect(page.getByTestId("sheet-done")).toBeVisible({ timeout: 30_000 });
});
