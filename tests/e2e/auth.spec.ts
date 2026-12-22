import { expect, test } from "@playwright/test";

// Свой вход целиком: админ заводит клиента с паролем, клиент входит, генерирует на подделке,
// срок доступа вышел — клиент видит экран окончания доступа. Перебор, сессии и CSRF — в интеграционных тестах auth.

test("админ создаёт клиента → клиент входит и генерирует → срок вышел → «Доступ закончился»", async ({ browser, page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `client-${unique}@test.local`;
  const clientPassword = "пароль-клиента-1";

  // Админ: создаёт клиента и начисляет кредиты.
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });
  await page.goto("/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByLabel("Пароль", { exact: true }).fill(clientPassword);
  await dialog.getByRole("radio", { name: "Рубли ₽" }).click();
  await dialog.getByLabel("Сумма, ₽").fill("100");
  await dialog.getByLabel("Валюта клиента").selectOption({ label: "Кредиты" });
  await expect(dialog.getByLabel("Кредитов за 1")).toHaveCount(0);
  await expect(dialog.getByLabel("Сколько кредитов студии")).toHaveValue("");
  await dialog.getByLabel("Сколько кредитов студии").fill("1000");
  await dialog.getByLabel("Имя").fill("Клиент");
  // Набор ключей выбирается тут же, в окне создания (раньше его привязывали отдельным запросом).
  await dialog.getByLabel("Набор ключей").selectOption({ label: "Тестовый набор (подделка) (MCP)" });
  await dialog.getByRole("button", { name: "Создать" }).click();
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();
  const details = page.getByTestId("admin-user-details");
  await expect(details).toContainText(clientEmail);
  await expect(details.getByLabel("Валюта клиента")).toHaveValue("");
  await expect(details).toContainText(/1\s000/);
  await details.getByLabel("Сколько кредитов").fill("100000");
  await details.getByRole("button", { name: "Начислить" }).click();
  await expect(details.getByTestId("admin-operation-row").first()).toContainText("Начисление");
  // Клиент: в своём браузере видит форму входа, неверный пароль — понятная ошибка, верный — студия.
  const clientContext = await browser.newContext();
  const client = await clientContext.newPage();
  await client.goto("/");
  await expect(client.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  await client.getByLabel("Почта").fill(clientEmail);
  await client.getByLabel("Пароль", { exact: true }).fill("не-тот-пароль");
  await client.getByRole("button", { name: "Войти" }).click();
  await expect(client.getByText("Неверная почта или пароль")).toBeVisible();
  await client.screenshot({ path: "test-results/auth-login.png" });
  await client.getByLabel("Пароль", { exact: true }).fill(clientPassword);
  await client.getByRole("button", { name: "Войти" }).click();
  await expect(client.getByTestId("app-shell")).toBeVisible();

  await expect(client.getByTestId("balance")).toContainText(/101\s000/);
  await client.getByLabel("Промпт").fill("Маяк в тумане");
  await client.getByTestId("run-button").click();
  await expect(client.getByTestId("card-ready").first()).toBeVisible({ timeout: 15_000 });

  // Админ ставит срок доступа вчерашним днём.
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dateText = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  const accessUntil = details.getByTestId("admin-access-until");
  await accessUntil.getByLabel("До какого дня").fill(dateText);
  await accessUntil.getByRole("button", { name: "Сохранить срок" }).click();
  await expect(accessUntil).toContainText("Закончился");

  // Открытая студия клиента сама закрывается экраном окончания доступа: поток событий закрылся, вход проверен заново.
  await expect(client.getByRole("heading", { name: "Доступ закончился" })).toBeVisible({ timeout: 15_000 });
  await expect(client.getByTestId("app-shell")).toHaveCount(0);
  await client.screenshot({ path: "test-results/auth-access-ended.png" });

  // Выход работает и после конца срока.
  await client.getByRole("button", { name: "Выйти" }).click();
  await expect(client.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  await clientContext.close();
});
