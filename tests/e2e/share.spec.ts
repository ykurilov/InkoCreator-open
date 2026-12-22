import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { animationsSettled } from "../helpers/viewer";

// «Поделиться» (specs/024-share-publish): опубликовать работу из просмотра → открыть открытую страницу → снять.
// Правила публикации, запрет для загрузок, админ и партнёрская метка — в tests/integration/shares.test.ts.

async function login(page: Page, prefix: string) {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
}

async function readyWork(page: Page, prompt: string): Promise<string> {
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt, count: 1 }) });
  expect(response.status(), await response.text()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await expect(async () => {
    const work = (await (await page.request.get(`/api/results/${id}`)).json()) as { status: string };
    expect(work.status).toBe("ready");
  }).toPass({ timeout: 30_000 });
  return id;
}

test("опубликовать → открыть страницу → снять: ссылка, страница без студии, после снятия — «не найдена»", async ({ page, context }) => {
  await login(page, "share");
  const id = await readyWork(page, "Маяк на скале в тумане");
  await page.goto(`/r/${id}`);
  const viewer = page.getByTestId("viewer");

  await viewer.getByRole("button", { name: "Поделиться" }).click();
  const dialog = page.getByRole("dialog", { name: "Поделиться" });
  await expect(dialog.getByTestId("share-publish")).toBeVisible();
  await animationsSettled(page);
  await dialog.screenshot({ path: test.info().outputPath("share-dialog-before.png") });
  await dialog.getByTestId("share-publish").click();
  const url = await dialog.getByTestId("share-url").inputValue();
  expect(url).toMatch(/\/w\/[A-Za-z0-9_-]{22}$/);
  await expect(dialog.getByTestId("share-copy")).toBeVisible();
  await expect(dialog.getByTestId("share-unpublish")).toBeVisible();
  await animationsSettled(page);
  await page.emulateMedia({ colorScheme: "light" });
  await dialog.screenshot({ path: test.info().outputPath("share-dialog-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await dialog.screenshot({ path: test.info().outputPath("share-dialog-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // Открытая страница: работа целиком, плашка «InkoCreator», ни одного скрипта студии.
  const path = new URL(url).pathname;
  const visitor = await context.browser()!.newPage();
  const scripts: string[] = [];
  visitor.on("request", (request) => request.resourceType() === "script" && scripts.push(request.url()));
  await visitor.goto(path);
  const media = visitor.getByTestId("share-media");
  await expect(media).toBeVisible();
  await expect.poll(() => media.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  await expect(visitor.getByTestId("share-made-in")).toHaveAccessibleName("Сделано в InkoCreator");
  expect(scripts).toEqual([]);
  await expect(visitor.locator("body")).not.toContainText("Маяк");
  await visitor.emulateMedia({ colorScheme: "light" });
  await visitor.screenshot({ path: test.info().outputPath("share-page-light.png") });
  await visitor.emulateMedia({ colorScheme: "dark" });
  await visitor.screenshot({ path: test.info().outputPath("share-page-dark.png") });

  // Окно опубликованной работы сразу показывает ссылку, и после перезагрузки; «Снять» — и страница больше не открывается.
  await page.reload();
  await viewer.getByRole("button", { name: "Поделиться" }).click();
  await expect(dialog.getByTestId("share-url")).toHaveValue(url);
  await dialog.getByTestId("share-unpublish").click();
  await expect(dialog.getByTestId("share-publish")).toBeVisible();

  const gone = await visitor.goto(path);
  expect(gone?.status()).toBe(404);
  await expect(visitor.getByTestId("share-gone")).toBeVisible();
  expect((await visitor.request.get(`${path}/file`)).status()).toBe(404);
  await visitor.close();
});

test("телефон: шторка «Поделиться» и узкая страница — работа и кнопка в пределах экрана @phone-only @phone", async ({ page }) => {
  await login(page, "share-phone");
  const id = await readyWork(page, "Кит в облаках");
  await page.goto(`/r/${id}`);
  await page.getByTestId("viewer").getByRole("button", { name: "Поделиться" }).click();
  const sheet = page.getByRole("dialog", { name: "Поделиться" });
  await sheet.getByTestId("share-publish").click();
  const url = await sheet.getByTestId("share-url").inputValue();
  await animationsSettled(page);
  await page.screenshot({ path: test.info().outputPath("share-sheet-phone.png") });

  await page.goto(new URL(url).pathname);
  const viewport = page.viewportSize()!;
  const media = page.getByTestId("share-media");
  await expect.poll(() => media.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  const box = (await media.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  const made = (await page.getByTestId("share-made-in").boundingBox())!;
  expect(made.x + made.width).toBeLessThanOrEqual(viewport.width);
  expect(made.y + made.height).toBeLessThanOrEqual(viewport.height);
  expect(made.height).toBeGreaterThanOrEqual(24);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  await page.screenshot({ path: test.info().outputPath("share-page-phone.png") });
});
