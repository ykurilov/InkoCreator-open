import { expect, test, type Page } from "@playwright/test";

// Вкладка админки «Модели» (specs/013-my-models, US5): стартовый набор и новинки.
// Сервер общий для параллельных тестов: правим только видео, добавляем в конец и возвращаем как было.
// Правила (кому добавляется новинка, 14 дней, права) — в tests/integration/model-sets.test.ts.

async function signIn(page: Page, role?: "admin") {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `admin-models-${unique}@test.local`, ...(role && { role }) } });
}

const starter = (page: Page) => page.getByRole("list", { name: "Стартовый набор" });
const catalog = (page: Page) => page.getByRole("list", { name: "Каталог" });
const starterNames = (page: Page) => starter(page).locator(".admin-models__name").allInnerTexts();
const savedStarter = (page: Page) =>
  page.waitForResponse((r) => r.url().includes("/api/admin/models/video/starter") && r.request().method() === "PUT" && r.ok());
const savedNovelty = (page: Page) =>
  page.waitForResponse((r) => r.url().includes("/api/admin/models/video/novelty") && r.request().method() === "PUT" && r.ok());

test("админ: стартовый набор видео — добавить, переставить, убрать; новинка — отметить и снять", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/admin");
  await page.getByRole("navigation", { name: "Разделы админки" }).getByRole("link", { name: "Модели" }).click();
  await expect(page).toHaveURL(/\/admin\/models$/);
  await page.getByRole("radio", { name: "Видео" }).click();

  await expect(starter(page)).toBeVisible();
  const before = await starterNames(page);
  expect(before).toEqual(expect.arrayContaining(["Kling 4.0", "Seedance 2.5"]));
  await expect(page.getByText("лучше 5–7")).toBeVisible();

  let saved = savedStarter(page);
  await catalog(page).getByRole("button", { name: "В стартовый набор: Seedance 2.0 Mini" }).click();
  await saved;
  await expect.poll(() => starterNames(page)).toEqual([...before, "Seedance 2.0 Mini"]);
  await expect(catalog(page).getByRole("button", { name: "В стартовый набор: Seedance 2.0 Mini" })).toHaveCount(0);

  // Переставить с клавиатуры: на одну строку вверх и обратно.
  saved = savedStarter(page);
  await starter(page).getByRole("button", { name: "Переместить: Seedance 2.0 Mini" }).press("ArrowUp");
  await saved;
  const moved = [...before.slice(0, -1), "Seedance 2.0 Mini", before.at(-1)!];
  await expect.poll(() => starterNames(page)).toEqual(moved);
  await page.reload();
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect.poll(() => starterNames(page)).toEqual(moved);

  saved = savedStarter(page);
  await starter(page).getByRole("button", { name: "Убрать: Seedance 2.0 Mini" }).click();
  await saved;
  await expect.poll(() => starterNames(page)).toEqual(before);

  const mark = catalog(page).getByRole("button", { name: "Новинка: Seedance 2.0 Mini" });
  await expect(mark).toHaveAttribute("aria-pressed", "false");
  let novelty = savedNovelty(page);
  await mark.click();
  await novelty;
  await expect(mark).toHaveAttribute("aria-pressed", "true");
  const row = catalog(page).locator("li").filter({ hasText: "Seedance 2.0 Mini" });
  await expect(row).toContainText("Новое · ещё 14 дн.");

  novelty = savedNovelty(page);
  await mark.click();
  await novelty;
  await expect(mark).toHaveAttribute("aria-pressed", "false");
  await expect(row).not.toContainText("Новое");
});

test("админ без набора MCP видит полный каталог и стартовый набор на /admin/models", async ({ page }) => {
  await signIn(page, "admin");
  const me = (await (await page.request.get("/api/auth/me")).json()) as { user: { id: string } };
  const unbind = await page.request.patch(`/api/admin/users/${me.user.id}`, { data: { keySetId: null } });
  expect(unbind.status()).toBe(200);

  await page.goto("/admin/models");
  await expect(starter(page)).toBeVisible();
  await expect(catalog(page).locator("li").first()).toBeVisible();
  expect((await starterNames(page)).length).toBeGreaterThan(0);

  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(starter(page)).toBeVisible();
  expect(await starterNames(page)).toEqual(expect.arrayContaining(["Kling 4.0", "Seedance 2.5"]));
});

test("не админ: вкладки «Модели» нет, адрес уводит на главную, запросы отклоняются", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings/admin/models");
  await expect(page).toHaveURL(/\/$/);
  expect((await page.request.get("/api/admin/models")).status()).toBe(403);
  expect((await page.request.put("/api/admin/models/video/starter", { data: { models: [] } })).status()).toBe(403);
});

test("телефон: вкладки и обе колонки влезают без горизонтальной прокрутки @phone-only @phone", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/settings/admin/models");
  const nav = page.getByRole("navigation", { name: "Разделы админки" });
  await expect(nav.getByRole("link", { name: "Модели" })).toHaveAttribute("aria-current", "page");
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(starter(page)).toBeVisible();
  await expect(catalog(page).getByRole("button", { name: /^Новинка: / }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  const button = catalog(page).getByRole("button", { name: /^Новинка: / }).first();
  const box = (await button.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});

test("админ: при ответе /api/admin/models без поля catalog (blue/green) экран «Модели» берёт каталог из bootstrap и не зависает", async ({ page }) => {
  await signIn(page, "admin");
  await page.route("**/api/admin/models", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const json = (await response.json()) as Record<string, unknown>;
    delete json.catalog;
    await route.fulfill({
      status: response.status(),
      contentType: "application/json",
      body: JSON.stringify(json),
    });
  });

  await page.goto("/admin/models");
  await expect(starter(page)).toBeVisible();
  await expect(catalog(page).locator("li").first()).toBeVisible();
});

test("админ без набора MCP при ответе /api/admin/models без поля catalog (blue/green) видит все модели и стартовый набор", async ({ page }) => {
  await signIn(page, "admin");
  const me = (await (await page.request.get("/api/auth/me")).json()) as { user: { id: string } };
  const unbind = await page.request.patch(`/api/admin/users/${me.user.id}`, { data: { keySetId: null } });
  expect(unbind.status()).toBe(200);

  await page.route("**/api/admin/models", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const json = (await response.json()) as Record<string, unknown>;
    delete json.catalog;
    await route.fulfill({
      status: response.status(),
      contentType: "application/json",
      body: JSON.stringify(json),
    });
  });

  await page.goto("/admin/models");
  await expect(starter(page)).toBeVisible();
  expect((await starterNames(page)).length).toBeGreaterThan(0);
  await expect(catalog(page).locator("li").first()).toBeVisible();
  expect(await catalog(page).locator("li").count()).toBeGreaterThanOrEqual(30);
  await expect(catalog(page)).toContainText("GPT Image 2.6 Sunburst");
  await expect(catalog(page)).toContainText("от ");

  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(starter(page)).toBeVisible();
  expect(await starterNames(page)).toEqual(expect.arrayContaining(["Kling 4.0", "Seedance 2.5"]));
  expect(await catalog(page).locator("li").count()).toBeGreaterThanOrEqual(30);
  await expect(catalog(page)).toContainText("Seedance 2.5");
});
