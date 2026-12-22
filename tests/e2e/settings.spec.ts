import { expect, test, type Page } from "@playwright/test";

// Настройки: тема переехала из меню профиля сюда; «Админка» — в левом меню и меню профиля только для admin.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, role: "user" | "admin") {
  const response = await page.request.post("/api/test/login", { data: { email: uniqueEmail(role), role } });
  expect(response.ok()).toBe(true);
}

test("админ: в меню профиля есть «Настройки» и «Админка», в настройках — «Оформление», тема меняется", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/");
  await page.getByTestId("user-menu-button").click();
  await page.screenshot({ path: "test-results/shots/ykc-user-menu.png" });
  await expect(page.getByTestId("user-menu").getByRole("link", { name: "Админка" })).toBeVisible();
  await page.getByTestId("user-menu").getByRole("link", { name: "Настройки" }).click();
  await expect(page).toHaveURL(/\/settings$/);

  const nav = page.getByRole("navigation", { name: "Разделы настроек" });
  await expect(nav.getByRole("link", { name: "Оформление" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Админка" })).toHaveCount(0);

  const html = page.locator("html");
  const before = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const nextTheme = (await html.getAttribute("data-theme")) === "dark" ? "light" : "dark";
  const themes = page.getByTestId("settings-appearance");
  await themes.getByText(nextTheme === "dark" ? "Тёмная" : "Светлая", { exact: true }).click();
  await expect(html).toHaveAttribute("data-theme", nextTheme);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe(before);
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", nextTheme);

  await themes.getByText("Светлая", { exact: true }).click();
  await expect(html).toHaveAttribute("data-theme", "light");
  await animationsDone(page); // переключатель плавно переезжает на новый вариант
  await page.screenshot({ path: "test-results/shots/ykc-settings-admin-light.png" });
  await themes.getByText("Тёмная", { exact: true }).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await animationsDone(page);
  await page.screenshot({ path: "test-results/shots/ykc-settings-admin-dark.png" });

  await page.getByTestId("rail").getByRole("link", { name: "Админка" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("button", { name: "Новый клиент" })).toBeVisible();
});

test("обычный пользователь: раздела «Админка» нет, адрес админки возвращает в студию", async ({ page }) => {
  await signIn(page, "user");
  await page.goto("/settings");
  await expect(page.getByTestId("settings-appearance")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Разделы настроек" }).getByRole("link", { name: "Админка" })).toHaveCount(0);

  await page.goto("/settings/admin");
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("app-shell")).toBeVisible();
});

test("телефон: настройки открываются из меню профиля @phone-only", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/");
  await page.getByRole("button", { name: "Меню" }).tap();
  await page.getByTestId("user-menu-button").tap();
  await page.getByTestId("user-menu").getByRole("link", { name: "Настройки" }).tap();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("rail")).toBeHidden();
  await expect(page.getByTestId("settings-appearance")).toBeVisible();
  await page.screenshot({ path: "test-results/shots/ykc-settings-phone.png" });
});

test("вкладка открыта до выкладки: кусок настроек пропал с сервера — страница сама перезагружается и открывает настройки", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/");
  await expect(page.getByTestId("user-menu-button")).toBeVisible();
  // Как после выкладки: куска настроек на сервере нет, пока страница не перезагрузилась, а свежая страница называет другой главный скрипт.
  // Кусок грузится заранее в простое и при открытии: сбой нужен на оба случая, иначе итог зависит от того, кто успел первым.
  let reloaded = false;
  let missed = false;
  page.on("request", (request) => {
    if (request.isNavigationRequest()) reloaded = true;
  });
  await page.route(/\/assets\/.*\.js$/, async (route) => {
    if (/settings/i.test(route.request().url()) && !reloaded) {
      missed = true;
      return route.fulfill({ status: 404, body: "" });
    }
    return route.fallback();
  });
  await page.route("**/", async (route) => {
    if (route.request().resourceType() !== "fetch") return route.fallback();
    const fresh = await route.fetch();
    const html = (await fresh.text()).replace(/src="\/assets\/main-[^"]+"/, 'src="/assets/main-deployed.js"');
    return route.fulfill({ status: fresh.status(), contentType: "text/html; charset=UTF-8", body: html });
  });
  await page.getByTestId("user-menu-button").click();
  await page.getByTestId("user-menu").getByRole("link", { name: "Настройки" }).click();
  await expect(page.getByRole("navigation", { name: "Разделы настроек" })).toBeVisible({ timeout: 15_000 });
  expect(missed).toBe(true);
});

/** Плавные переходы на странице закончились: снимок — уже в покое. */
function animationsDone(page: Page) {
  return page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
}
