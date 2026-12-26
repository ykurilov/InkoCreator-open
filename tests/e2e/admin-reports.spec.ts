import { expect, test, type Page } from "@playwright/test";

// Фильтры списка пользователей и выгрузка CSV. Фильтры и содержимое файла проверяют интеграционные тесты admin-reports;
// здесь — что экран собран и работает вместе с сервером.

async function loginAdmin(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });
  return unique;
}

async function noHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    boxes: [...document.querySelectorAll("*")]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX))
      .map((el) => `${el.tagName}.${el.className} ${el.scrollWidth}>${el.clientWidth}`),
  }));
  expect(overflow).toEqual({ page: 0, boxes: [] });
}

test("админ фильтрует пользователей, видит, сколько нашлось, и скачивает их в CSV @phone", async ({ page }) => {
  const unique = await loginAdmin(page);
  for (const name of ["first", "second"]) {
    await page.request.post("/api/admin/users", { data: { email: `${name}-${unique}@test.local`, password: "пароль-клиента" } });
  }
  await page.request.post("/api/admin/users", { data: { email: `blocked-${unique}@test.local`, password: "пароль-клиента" } });
  const listRes = await page.request.get(`/api/admin/users?query=blocked-${unique}`);
  const blockedId = ((await listRes.json()) as { users: { id: string }[] }).users[0]!.id;
  await page.request.patch(`/api/admin/users/${blockedId}`, { data: { access: "blocked" } });

  await page.goto("/admin");
  await page.getByLabel("Поиск по почте и имени").fill(unique);
  const count = page.getByTestId("admin-users-count");
  await expect(count).toHaveText("Найдено: 4");

  const filters = page.getByTestId("admin-user-filters");
  await filters.getByLabel("Доступ").selectOption("active");
  await expect(count).toHaveText("Найдено: 3");
  await filters.getByLabel("Порядок").selectOption("email_asc");
  await expect(page.getByTestId("admin-user-row").first()).toContainText(`admin-${unique}`);

  const href = await page.getByTestId("admin-users-csv").getAttribute("href");
  expect(href).toContain(`query=${unique}`);
  expect(href).toContain("access=active");
  const response = await page.request.get(href!);
  expect(response.status()).toBe(200);
  const lines = (await response.body()).subarray(3).toString("utf8").trim().split("\r\n");
  expect(lines[0]).toMatch(/^Почта;Имя;Доступ;Роль;Баланс/);
  expect(lines.slice(1).map((line) => line.split(";")[0])).toEqual([
    `admin-${unique}@test.local`,
    `first-${unique}@test.local`,
    `second-${unique}@test.local`,
  ]);

  // Сразу после ввода нового запроса (до окончания debounce) ссылка CSV уже содержит новый query.
  const instantQuery = `first-${unique}`;
  await page.getByLabel("Поиск по почте и имени").fill(instantQuery);
  const immediateHref = await page.getByTestId("admin-users-csv").getAttribute("href");
  expect(immediateHref).toContain(`query=${encodeURIComponent(instantQuery)}`);

  await noHorizontalScroll(page);
});
