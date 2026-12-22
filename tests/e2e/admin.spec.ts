import { expect, test } from "@playwright/test";

// US5: админ создаёт клиента, начисляет кредиты и видит операцию в истории.
// Права (403 для не админа), повторы и гонки проверяют интеграционные тесты admin-api и credits.
test("админ создаёт клиента, начисляет кредиты и видит операцию в истории", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const guestEmail = `guest-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });

  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin$/);
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(guestEmail.toUpperCase());
  await dialog.getByLabel("Пароль", { exact: true }).fill("пароль-клиента");
  await dialog.getByLabel("Валюта клиента").selectOption("USD");
  await expect(dialog.getByLabel("Кредитов за 1")).toHaveValue("42500");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await expect(dialog.getByTestId("admin-client-created")).toContainText("пароль-клиента");
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  const details = page.getByTestId("admin-user-details");
  await expect(details).toContainText(guestEmail);
  await expect(details.getByTestId("admin-client-profile").getByLabel("Кредитов за 1")).toHaveValue("42500");
  await expect(details).toContainText("Активен");

  await details.getByLabel("Сколько кредитов").fill("6 000 000");
  await details.getByLabel("Причина").fill("на пробу");
  await details.getByRole("button", { name: "Начислить" }).click();

  const operation = details.getByTestId("admin-operation-row").first();
  await expect(operation).toContainText("Начисление");
  await expect(operation).toContainText(/\+6\s000\s000/);
  await expect(operation).toContainText("на пробу");
  await expect(details.getByRole("radio", { name: "ElevenLabs" })).toHaveCount(0);
  await page.getByTestId("admin-clients-back").click();
  const row = page.getByTestId("admin-user-row").filter({ hasText: guestEmail });
  await expect(row).toContainText(/6\s000\s000/);
  // Таблица во всю ширину: в узкой колонке настроек почта ломалась по букве, и строка вырастала в разы.
  expect((await row.boundingBox())!.height).toBeLessThan(80);
});

// Телефон: после начисления сумма и новый баланс видны сразу, без горизонтальной прокрутки.
test("телефон: начисление видно с суммой и балансом без горизонтальной прокрутки @phone-only @phone", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const guestEmail = `guest-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });

  await page.goto("/settings/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(guestEmail);
  await dialog.getByLabel("Пароль", { exact: true }).fill("пароль-клиента");
  await dialog.getByLabel("Валюта клиента").selectOption("USD");
  await expect(dialog.getByLabel("Кредитов за 1")).toHaveValue("42500");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  const details = page.getByTestId("admin-user-details");
  await expect(details).toBeInViewport();
  await details.getByLabel("Сколько кредитов").fill("1000");
  await details.getByRole("button", { name: "Начислить" }).click();

  const done = details.getByTestId("admin-grant-done");
  await expect(done).toContainText(/\+1\s000/);
  await expect(done).toContainText(/Баланс: 1\s000/);

  const operation = details.getByTestId("admin-operation-row").first();
  await expect(operation).toContainText("Начисление");
  const viewportWidth = page.viewportSize()!.width;
  for (const cell of await operation.getByRole("cell").all()) {
    const box = (await cell.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
  }
  const horizontalOverflow = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("*")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && ["auto", "scroll"].includes(getComputedStyle(el).overflowX))
        .map((el) => `${el.tagName}.${el.className} ${el.scrollWidth}>${el.clientWidth}`),
    );
  expect(await horizontalOverflow()).toEqual([]);
  await page.screenshot({ path: "test-results/admin-grant-phone.png" });

  // Список на узком экране: строки сложены, без горизонтальной прокрутки.
  await page.getByTestId("admin-clients-back").click();
  const row = page.getByTestId("admin-user-row").filter({ hasText: guestEmail });
  await expect(row).toContainText(/1\s000/);
  expect(await horizontalOverflow()).toEqual([]);
  await page.screenshot({ path: "test-results/shots/inko-admin-clients-phone.png", fullPage: true });
});

test("цены в кредитах ElevenLabs без наценки", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: `rates-${crypto.randomUUID()}@test.local`, role: "admin" } });
  await page.goto("/admin/prices");
  await expect(page.getByTestId("admin-el-prices")).toBeVisible();
  await expect(page.getByText("Общая наценка")).toHaveCount(0);
  await page.getByLabel("Поиск модели").fill("Seedance 2.5");
  await expect(page.getByTestId("admin-el-prices")).toContainText(/1\s303 кр/);
});
