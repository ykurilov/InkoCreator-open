import { expect, test, type Page } from "@playwright/test";

// Этап 4: админ собирает клиента целиком — набор ключей, клиент с наценкой, сроком и кредитами со сроком — и меняет
// наценку; открытая студия клиента сама показывает новую цену. Поставщик — подделка: ключи не проверяются.

const dayText = (offsetDays: number) => {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

test("админ: набор ключей → клиент с наценкой, сроком и кредитами → клиент видит цену → смена наценки обновляет цену без перезагрузки", async ({ browser, page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const setName = `Набор ${unique}`;
  const clientEmail = `client-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });

  // Набор (в e2e без живого Antidebot создаётся пустой MCP-набор).
  await page.goto("/admin/keys");
  await page.getByRole("button", { name: "Новый набор" }).click();
  const keyDialog = page.getByRole("dialog");
  await keyDialog.getByLabel("Название").fill(setName);
  await keyDialog.getByRole("button", { name: "Создать" }).click();
  const card = page.getByTestId("admin-key-set").filter({ hasText: setName });
  await expect(card).toContainText("Не подключён");
  await expect(card).toContainText("Мест занято: 0 из 2");

  // Клиент: набор, наценка ×2, доступ на месяц, 100 000 кредитов, которые сгорят через 10 дней.
  await page.goto("/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByRole("button", { name: "Сгенерировать" }).click();
  const password = await dialog.getByLabel("Пароль", { exact: true }).inputValue();
  expect(password.length).toBeGreaterThanOrEqual(12);
  await dialog.getByLabel("Набор ключей").selectOption({ label: `${setName} (MCP · 0 из 2)` });
  await dialog.getByLabel("Доступ до").fill(dayText(30));
  await dialog.getByLabel("Сколько кредитов").fill("100000");
  await dialog.getByLabel("Сгорят").fill(dayText(10));
  await dialog.getByText("Дополнительно (имя, своя наценка)").click();
  await dialog.getByLabel("Индивидуальная наценка").fill("2");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await expect(dialog.getByTestId("admin-client-created")).toContainText(clientEmail);
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  // Открывается карточка клиента по URL; из неё — назад к списку, где он одной строкой.
  const details = page.getByTestId("admin-user-details");
  await expect(details).toContainText(clientEmail);
  await page.getByTestId("admin-clients-back").click();
  await expect(details).toHaveCount(0);
  const row = page.getByTestId("admin-user-row").filter({ hasText: clientEmail });
  await expect(row).toContainText(setName);
  await expect(row).toContainText("×2");
  await expect(row).toContainText(/со сроком 100\s000 · ближайшее/);
  await row.getByRole("link", { name: clientEmail }).click();
  await expect(details).toContainText(clientEmail);

  // Клиент входит в свой браузер и видит цену.
  const clientContext = await browser.newContext();
  const client = await clientContext.newPage();
  await client.goto("/");
  await client.getByLabel("Почта").fill(clientEmail);
  await client.getByLabel("Пароль", { exact: true }).fill(password);
  await client.getByRole("button", { name: "Войти" }).click();
  await expect(client.getByTestId("app-shell")).toBeVisible();
  await client.getByLabel("Промпт").fill("Маяк в тумане");
  await expect(client.getByTestId("run-button")).toBeVisible();
  const before = await runCost(client);
  expect(before).toBeGreaterThan(0);

  // Админ ставит наценку ×4: цена в открытой студии растёт сама, без перезагрузки.
  const profile = details.getByTestId("admin-client-profile");
  await profile.getByLabel("Наценка").fill("4");
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await expect.poll(() => runCost(client), { timeout: 15_000 }).toBeGreaterThan(before * 1.8);
  await page.getByTestId("admin-clients-back").click();
  await expect(row).toContainText("×4");

  await clientContext.close();
});

test("админ: наценка ниже 1 сохраняется сразу, списание не больше баланса", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `low-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });
  await page.goto("/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByLabel("Пароль", { exact: true }).fill("пароль-клиента-1");
  await dialog.getByLabel("Сколько кредитов").fill("500");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  const details = page.getByTestId("admin-user-details");
  const profile = details.getByTestId("admin-client-profile");
  await profile.getByLabel("Наценка").fill("0,8");
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await page.getByTestId("admin-clients-back").click();
  const row = page.getByTestId("admin-user-row").filter({ hasText: clientEmail });
  await expect(row).toContainText("×0,8");
  await row.getByRole("link", { name: clientEmail }).click();

  const credits = details.getByRole("form", { name: "Начисление и списание кредитов" });
  await credits.getByRole("radio", { name: "Списать" }).click();
  await credits.getByLabel("Сколько кредитов").fill("900");
  await credits.getByRole("button", { name: "Списать" }).click();
  await expect(credits).toContainText("На балансе только 500");
  await credits.getByLabel("Сколько кредитов").fill("200");
  await credits.getByLabel("Причина").fill("ошибочное начисление");
  await credits.getByRole("button", { name: "Списать" }).click();
  await page.getByRole("dialog", { name: "Списать кредиты?" }).getByRole("button", { name: /^Списать/ }).click();
  await expect(credits.getByTestId("admin-grant-done")).toContainText(/Списано −200/);
  await expect(details.getByTestId("admin-operation-row").first()).toContainText("Списание админом");
});

// Снимки админки в обеих темах: смотрим глазами и сверяем вёрстку.
for (const theme of ["light", "dark"] as const) {
  test(`снимки админки: ${theme}`, async ({ page }) => {
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });
    await page.addInitScript((value) => localStorage.setItem("theme", value), theme);
    await page.goto("/admin");
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await page.getByRole("button", { name: "Новый клиент" }).click();
    await page.getByRole("dialog").getByLabel("Почта нового клиента").fill(`shot-${unique}@test.local`);
    await page.getByRole("dialog").getByRole("button", { name: "Сгенерировать" }).click();
    await page.screenshot({ path: `test-results/shots/inko-admin-create-${theme}.png` });
    await page.getByRole("dialog").getByRole("button", { name: "Отмена" }).click();

    await page.getByRole("button", { name: "Новый клиент" }).click();
    await page.getByRole("dialog").getByLabel("Почта нового клиента").fill(`card-${unique}@test.local`);
    await page.getByRole("dialog").getByLabel("Пароль", { exact: true }).fill("пароль-клиента-1");
    await page.getByRole("dialog").getByLabel("Сколько кредитов").fill("2500");
    await page.getByRole("dialog").getByLabel("Сгорят").fill(dayText(14));
    await page.getByRole("dialog").getByRole("button", { name: "Создать" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Открыть карточку клиента" }).click();
    await expect(page.getByTestId("admin-user-details")).toBeVisible();
    await page.screenshot({ path: `test-results/shots/inko-admin-clients-card-${theme}.png`, fullPage: true });
    await page.getByTestId("admin-clients-back").click();
    await expect(page.getByTestId("admin-user-row").first()).toBeVisible();
    await page.screenshot({ path: `test-results/shots/inko-admin-clients-${theme}.png`, fullPage: true });

    await page.goto("/admin/keys");
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await expect(page.getByRole("heading", { name: "Наборы MCP" })).toBeVisible();
    await page.screenshot({ path: `test-results/shots/inko-admin-keys-${theme}.png`, fullPage: true });

    await page.goto("/admin/prices");
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await expect(page.getByTestId("admin-el-prices")).toBeVisible();
    await page.getByTestId("admin-el-model").first().locator("summary").click();
    await page.screenshot({ path: `test-results/shots/inko-admin-prices-${theme}.png`, fullPage: true });
  });
}

test("админ: карточка клиента по прямому URL /admin/users/:id переживает F5, а блокировка требует подтверждения", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `direct-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });

  const created = await page.request.post("/api/admin/users", {
    data: { email: clientEmail, password: "пароль-клиента-1", name: "Ольга" },
  });
  expect(created.status()).toBe(201);
  const { user } = (await created.json()) as { user: { id: string } };

  await page.goto(`/admin/users/${user.id}`);
  const details = page.getByTestId("admin-user-details");
  await expect(details).toContainText(clientEmail);
  await expect(details).toContainText("Ольга");
  await expect(details).toContainText("Активен");
  // Когда пароль уже задан, форма смены пароля свёрнута.
  await expect(details.getByRole("button", { name: "Сменить пароль" })).toBeVisible();
  await expect(details.getByLabel("Новый пароль")).toHaveCount(0);

  // F5 сохраняет карточку клиента.
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/admin/users/${user.id}$`));
  await expect(details).toContainText(clientEmail);
  await expect(details).toContainText("Активен");

  // Блокировка требует подтверждения: отмена оставляет клиента активным, подтверждение блокирует.
  await details.getByRole("button", { name: "Заблокировать" }).click();
  const confirmDialog = page.getByRole("dialog", { name: "Заблокировать клиента?" });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "Отмена" }).click();
  await expect(confirmDialog).toBeHidden();
  await expect(details).toContainText("Активен");

  await details.getByRole("button", { name: "Заблокировать" }).click();
  await confirmDialog.getByRole("button", { name: "Заблокировать" }).click();
  await expect(confirmDialog).toBeHidden();
  await expect(details).toContainText("Заблокирован");

  await page.reload();
  await expect(details).toContainText("Заблокирован");
});
