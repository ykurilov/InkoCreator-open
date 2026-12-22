import { expect, test, type Page } from "@playwright/test";

// Вход и оболочка (S1). Тестовый вход: POST /api/test/login ставит cookie сессии в контекст страницы.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, body: { email: string; role?: "user" | "admin"; access?: "active" | "blocked" }) {
  const response = await page.request.post("/api/test/login", { data: body });
  expect(response.ok()).toBe(true);
}

test("без входа — экран «Войти», вход открывает студию", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();

  // После выхода на общем компьютере черновики (личные тексты, ссылки на фото) не остаются, настройки вида — да.
  await page.evaluate(() => {
    for (const key of ["yk-prompt-draft:u1", "yk-theme"]) localStorage.setItem(key, "{}");
  });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("yk-")))).toEqual(["yk-theme"]);
  await expect(page.getByLabel("Почта")).toBeVisible();
  await expect(page.getByLabel("Пароль", { exact: true })).toBeVisible();

  await signIn(page, { email: uniqueEmail("user") });
  await page.reload();
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await expect(page.getByTestId("balance")).toContainText("0");
  await expect(page.getByRole("link", { name: "Админка" })).toHaveCount(0);
});

test("вход другим аккаунтом в соседней вкладке перезагружает эту: она не работает от чужого имени", async ({ page, context }) => {
  await signIn(page, { email: uniqueEmail("first") });
  await page.goto("/");
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await page.evaluate(() => ((window as unknown as { before: boolean }).before = true));

  const other = await context.newPage();
  await signIn(other, { email: uniqueEmail("second") });
  await other.goto("/");
  await expect(other.getByTestId("app-shell")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { before?: boolean }).before ?? false)).toBe(false);
  await expect(page.getByTestId("app-shell")).toBeVisible();
});

test("выход в соседней вкладке закрывает студию и в этой: личное не остаётся на экране", async ({ page, context }) => {
  await signIn(page, { email: uniqueEmail("leaving") });
  await page.goto("/");
  await expect(page.getByTestId("app-shell")).toBeVisible();

  const other = await context.newPage();
  await other.request.post("/api/test/logout");
  await other.goto("/");
  await expect(other.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  await expect(page.getByTestId("app-shell")).toHaveCount(0);
});

test("вернулись во вкладку, а вход уже другой — она перезагружается, даже если соседняя ничего не сообщила", async ({ page }) => {
  await signIn(page, { email: uniqueEmail("first") });
  await page.goto("/");
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await page.evaluate(() => ((window as unknown as { before: boolean }).before = true));

  // Cookie сменилась без загрузки страницы — как при входе в соседней вкладке, когда память браузера недоступна.
  await signIn(page, { email: uniqueEmail("second") });
  // Перезагрузка может начаться, пока evaluate ещё возвращает ответ.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))).catch(() => undefined);
  await expect.poll(() => page.evaluate(() => (window as unknown as { before?: boolean }).before ?? false).catch(() => true)).toBe(false);
  await expect(page.getByTestId("app-shell")).toBeVisible();
});

test("заблокированный — «Доступ закрыт», без студии", async ({ page }) => {
  await signIn(page, { email: uniqueEmail("blocked"), access: "blocked" });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Доступ закрыт" })).toBeVisible();
  await expect(page.getByTestId("app-shell")).toHaveCount(0);
});

test("меню складывается, выбор переживает перезагрузку; для админа есть «Админка» в левом меню и меню профиля", async ({ page }) => {
  await signIn(page, { email: uniqueEmail("admin"), role: "admin" });
  await page.goto("/");
  const rail = page.getByTestId("rail");
  await expect(rail).toHaveAttribute("data-expanded", "false");
  await expect(rail.getByRole("link", { name: "Админка" })).toBeVisible();

  await page.getByRole("button", { name: "Развернуть меню" }).click();
  await expect(rail).toHaveAttribute("data-expanded", "true");
  await expect(rail.getByText("Студия")).toBeVisible();
  // Подписи пунктов помещаются в развёрнутое меню и не вылезают за его край.
  const overflow = await rail.evaluate((nav) =>
    [...nav.querySelectorAll(".rail__label")]
      .filter((label) => label.getBoundingClientRect().right > label.closest(".rail__item")!.getBoundingClientRect().right)
      .map((label) => label.textContent),
  );
  expect(overflow).toEqual([]);
  await page.reload();
  await expect(page.getByTestId("rail")).toHaveAttribute("data-expanded", "true");

  await page.getByRole("button", { name: "Свернуть меню" }).click();
  await expect(rail).toHaveAttribute("data-expanded", "false");
  await expect(rail.getByText("Студия")).toBeHidden();

  // Настройки — и в левом меню.
  await rail.getByRole("link", { name: "Настройки" }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await page.goto("/");

  await page.getByTestId("user-menu-button").click();
  const menu = page.getByTestId("user-menu");
  await expect(menu.getByRole("link", { name: "Настройки" })).toBeVisible();
  await expect(menu.getByRole("link", { name: "Админка" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Выйти" })).toBeVisible();
  await expect(menu.getByText("Тема", { exact: true })).toHaveCount(0);
});

test("телефон: меню открывается касанием @phone-only", async ({ page }) => {
  await signIn(page, { email: uniqueEmail("phone") });
  await page.goto("/");
  const rail = page.getByTestId("rail");
  await expect(rail).toBeHidden();
  await page.getByRole("button", { name: "Меню" }).tap();
  await expect(rail).toBeVisible();
  await expect(rail.getByText("Студия")).toBeVisible();
  await page.getByRole("link", { name: "Студия" }).tap();
  await expect(rail).toBeHidden();
});
