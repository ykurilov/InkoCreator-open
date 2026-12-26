import { expect, test, type Page } from "@playwright/test";

// Этап 4: админ собирает клиента целиком — набор ключей, клиент с курсом, сроком и кредитами со сроком — и меняет
// курс; открытая студия клиента сама показывает новую цену. Поставщик — подделка: ключи не проверяются.

const dayText = (offsetDays: number) => {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

test("админ: набор ключей → клиент с курсом, сроком и кредитами → клиент видит цену → смена курса обновляет цену без перезагрузки", async ({ browser, page }) => {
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
  await expect(card).toContainText("Мест: 0 из 2");

  // Клиент: набор, курс ×2, доступ на месяц, 100 000 кредитов, которые сгорят через 10 дней.
  await page.goto("/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByRole("button", { name: "Сгенерировать" }).click();
  const password = await dialog.getByLabel("Пароль", { exact: true }).inputValue();
  expect(password.length).toBeGreaterThanOrEqual(12);
  await dialog.getByLabel("Набор ключей").selectOption({ label: `${setName} (MCP · 0 из 2)` });
  await dialog.getByLabel("Доступ до").fill(dayText(30));
  await expect(dialog.getByLabel("Время окончания")).toHaveValue("23:59");
  await dialog.getByLabel("Время окончания").fill("14:35");
  await dialog.getByLabel("Сколько кредитов").fill("100000");
  await dialog.getByLabel("Сгорят").fill(dayText(10));
  await expect(dialog.getByLabel("Валюта клиента")).toHaveValue("RUB");
  await expect(dialog.getByLabel("Кредитов за 1")).toHaveValue("500");
  await dialog.getByLabel("Валюта клиента").selectOption("EUR");
  await expect(dialog.getByLabel("Кредитов за 1")).toHaveValue("44500");
  await dialog.getByLabel("Кредитов за 1").fill("0,5");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await expect(dialog.getByTestId("admin-client-created")).toContainText(clientEmail);
  await expect(dialog.getByTestId("admin-client-created")).toContainText("14:35 (UTC");
  await expect(dialog.getByTestId("admin-client-created")).toContainText(/Баланс: 200\s000,00\s€/);
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  // Открывается карточка клиента по URL; из неё — назад к списку, где он одной строкой.
  const details = page.getByTestId("admin-user-details");
  await expect(details).toContainText(clientEmail);
  const access = details.getByTestId("admin-access-until");
  await expect(access.getByLabel("Время окончания")).toHaveValue("14:35");
  await access.getByLabel("Время окончания").fill("16:45");
  await access.getByRole("button", { name: "Сохранить срок" }).click();
  await expect(access.getByRole("heading")).toContainText("16:45");
  await page.reload();
  await expect(access.getByLabel("Время окончания")).toHaveValue("16:45");
  await expect(access.getByLabel("До какого дня")).toHaveValue(dayText(30));
  await expect(details.getByRole("radio", { name: "ElevenLabs" })).toHaveCount(0);
  await page.getByTestId("admin-clients-back").click();
  await expect(details).toHaveCount(0);
  const row = page.getByTestId("admin-user-row").filter({ hasText: clientEmail });
  await expect(row).toContainText(setName);
  await expect(row).toContainText(/0,5 кр. за 1 €/);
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
  await expect(client.getByTestId("balance")).toContainText(/200\s000,00\s€/);

  // Админ ставит курс 0,25: цена в открытой студии растёт сама, без перезагрузки.
  const profile = details.getByTestId("admin-client-profile");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("0,5");
  await profile.getByLabel("Валюта клиента").selectOption("USD");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("42500");
  await profile.getByLabel("Валюта клиента").selectOption("EUR");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("0,5");
  await profile.getByLabel("Кредитов за 1").fill("0,25");
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await expect.poll(() => runCost(client), { timeout: 15_000 }).toBe(before * 2);
  await expect(client.getByTestId("balance")).toContainText(/400\s000/);
  await client.goto("/settings/credits");
  await expect(client.getByTestId("credit-history-row").first()).toContainText(/\+400\s000,00\s€/);
  await expect(client.getByTestId("settings-credits")).toContainText(/со сроком 400\s000/);
  await page.getByTestId("admin-clients-back").click();
  await expect(row).toContainText(/0,25 кр. за 1 €/);
  await row.getByRole("link", { name: clientEmail }).click();
  await details.getByRole("radio", { name: "Евро €" }).click();
  await details.getByLabel("Сумма, €").fill("5");
  await details.getByRole("button", { name: "Начислить" }).click();
  await expect(details).toContainText("Укажите сумму за целое число кредитов");
  await details.getByLabel("Сумма, €").fill("20");
  await details.getByRole("button", { name: "Начислить" }).click();
  await expect(details.getByTestId("admin-grant-done")).toContainText("+5");
  await expect(client.getByTestId("balance")).toContainText(/400\s020,00\s€/);

  await profile.getByLabel("Валюта клиента").selectOption({ label: "Кредиты" });
  await expect(profile.getByLabel("Кредитов за 1")).toHaveCount(0);
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await expect(client.getByTestId("balance")).toContainText(/100\s005/, { timeout: 15_000 });
  await expect(client.getByTestId("credit-history-row").first()).not.toContainText("€");
  await page.reload();
  await expect(profile.getByLabel("Валюта клиента")).toHaveValue("");
  await expect(details.getByRole("radio", { name: "Евро €" })).toHaveCount(0);
  await profile.getByLabel("Валюта клиента").selectOption("RUB");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("500");
  await clientContext.close();
});

test("админ: курс ниже 1 сохраняется сразу, списание не больше баланса", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `low-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });
  await page.goto("/admin");
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByLabel("Пароль", { exact: true }).fill("пароль-клиента-1");
  await dialog.getByLabel("Валюта клиента").selectOption("RUB");
  await expect(dialog.getByLabel("Кредитов за 1 ₽")).toHaveValue("500");
  await dialog.getByRole("radio", { name: "Рубли ₽" }).click();
  await dialog.getByLabel("Сумма, ₽").fill("1");
  await expect(dialog).toContainText(/500 кр. студии · клиент увидит 1,00\s₽/);
  await dialog.getByRole("button", { name: "На 3 ч" }).click();
  await dialog.getByRole("button", { name: "До конца доступа" }).click();
  const ending = await dialog.getByLabel("Время окончания").inputValue();
  await expect(dialog).toContainText("Вместе с доступом в " + ending);
  const submitted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/api/admin/users"));
  await dialog.getByRole("button", { name: "Создать" }).click();
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  const details = page.getByTestId("admin-user-details");
  const body = (await submitted).postDataJSON();
  expect(body.grant.amount).toBe(500);
  expect(body.grant.expiresAt).toBe(body.accessUntil);
  expect(Math.abs(Date.parse(body.accessUntil) - Date.now() - 3 * 3_600_000)).toBeLessThan(65_000);
  const profile = details.getByTestId("admin-client-profile");
  await profile.getByLabel("Кредитов за 1").fill("0,8");
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await page.getByTestId("admin-clients-back").click();
  const row = page.getByTestId("admin-user-row").filter({ hasText: clientEmail });
  await expect(row).toContainText(/0,8 кр. за 1 ₽/);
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
    await page.getByRole("dialog").getByLabel("Валюта клиента").selectOption("EUR");
    await expect(page.getByRole("dialog").getByLabel("Кредитов за 1")).toHaveValue("44500");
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

test("админ: свежие данные карточки обновляют нетронутые поля и не откатывают чужие правки при сохранении имени", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `stale-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-${unique}@test.local`, role: "admin" } });

  const setARes = await page.request.post("/api/admin/key-sets", { data: { name: `SetA-${unique}` } });
  const setBRes = await page.request.post("/api/admin/key-sets", { data: { name: `SetB-${unique}` } });
  expect(setARes.status()).toBe(201);
  expect(setBRes.status()).toBe(201);
  const setAId = ((await setARes.json()) as { keySet: { id: string } }).keySet.id;
  const setBId = ((await setBRes.json()) as { keySet: { id: string } }).keySet.id;

  const initialDay = dayText(10);
  const freshDay = dayText(20);
  const created = await page.request.post("/api/admin/users", {
    data: {
      email: clientEmail,
      password: "пароль-клиента-1",
      name: "Старое имя",
      keySetId: setAId,
      creditCurrency: "RUB",
      creditScale: 0.002,
      accessUntil: `${initialDay}T12:00:00.000Z`,
    },
  });
  expect(created.status()).toBe(201);
  const userId = ((await created.json()) as { user: { id: string } }).user.id;

  // Загружаем список, чтобы в кэше оказался старый снимок клиента.
  await page.goto(`/admin?query=${encodeURIComponent(clientEmail)}`);
  const row = page.getByTestId("admin-user-row").filter({ hasText: clientEmail });
  await expect(row).toBeVisible();

  // Второй админ в фоне меняет набор, валюту, курс и срок доступа.
  const remotePatch = await page.request.patch(`/api/admin/users/${userId}`, {
    data: {
      keySetId: setBId,
      creditCurrency: "EUR",
      creditScale: 2,
      accessUntil: `${freshDay}T14:30:00.000Z`,
    },
  });
  expect(remotePatch.status()).toBe(200);

  // Первый админ открывает карточку из кэша списка и дожидается свежего GET.
  const freshGet = page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith(`/api/admin/users/${userId}`) && r.ok());
  await row.getByRole("link", { name: clientEmail }).click();
  await freshGet;

  const details = page.getByTestId("admin-user-details");
  const profile = details.getByTestId("admin-client-profile");
  const access = details.getByTestId("admin-access-until");

  // Нетронутые поля синхронизировались со свежими данными.
  await expect(profile.getByLabel("Набор ключей")).toHaveValue(setBId);
  await expect(profile.getByLabel("Валюта клиента")).toHaveValue("EUR");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("0,5");
  await expect(access.getByLabel("До какого дня")).toHaveValue(freshDay);

  // Правим только имя и сохраняем: PATCH отправляет только name и не откатывает чужие правки.
  await profile.getByLabel("Имя").fill("Новое имя");
  const patchReq = page.waitForRequest((r) => r.method() === "PATCH" && r.url().endsWith(`/api/admin/users/${userId}`));
  const patchRes = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith(`/api/admin/users/${userId}`) && r.ok());
  await profile.getByRole("button", { name: "Сохранить" }).click();
  const sentBody = (await patchReq).postDataJSON() as Record<string, unknown>;
  await patchRes;
  expect(sentBody).toEqual({ name: "Новое имя" });

  await page.reload();
  await expect(profile.getByLabel("Имя")).toHaveValue("Новое имя");
  await expect(profile.getByLabel("Набор ключей")).toHaveValue(setBId);
  await expect(profile.getByLabel("Валюта клиента")).toHaveValue("EUR");
  await expect(profile.getByLabel("Кредитов за 1")).toHaveValue("0,5");
});

test("админ: пагинация клиентов не перескакивает за последнюю страницу при двойном клике и честно показывает диапазон при blue/green без offset", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `admin-pag-${unique}@test.local`, role: "admin" } });

  const makeUser = (index: number) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    email: `u${index}-${unique}@test.local`,
    name: `Клиент ${index}`,
    access: "active" as const,
    role: "user" as const,
    balance: 100,
    expiring: { amount: 0, expiresAt: null },
    accessUntil: null,
    hasPassword: true,
    lastSeenAt: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    keySetId: null,
    priceMarkup: null,
    creditCurrency: null,
    creditScale: null,
  });

  const page1Users = Array.from({ length: 200 }, (_, i) => makeUser(i + 1));
  const page2Users = [makeUser(201)];
  let releasePage2: (() => void) | null = null;
  let page2Started: (() => void) | null = null;
  const page2Requested = new Promise<void>((resolve) => { page2Started = resolve; });
  let omitOffset = false;

  await page.route("**/api/admin/users**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname !== "/api/admin/users" || req.method() !== "GET") {
      await route.continue();
      return;
    }
    const reqOffset = Number(url.searchParams.get("offset") ?? "0");
    if (omitOffset) {
      // Имитация старой копии при blue/green: проигнорировала offset и вернула первую страницу без поля offset.
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ users: page1Users, total: 201, limit: 200 }),
      });
      return;
    }
    if (reqOffset >= 200) {
      page2Started?.();
      await new Promise<void>((resolve) => { releasePage2 = resolve; });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ users: page2Users, total: 201, limit: 200, offset: 200 }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ users: page1Users, total: 201, limit: 200, offset: 0 }),
    });
  });

  await page.goto("/admin");
  const nav = page.getByTestId("admin-users-pagination");
  const prevBtn = nav.getByRole("button", { name: "← Назад" });
  const nextBtn = nav.getByRole("button", { name: "Вперёд →" });
  await expect(nav).toContainText("Страница 1 из 2");
  await expect(prevBtn).toBeDisabled();
  await expect(nextBtn).toBeEnabled();

  // Жмём «Вперёд →»: пока грузится вторая страница (keepPreviousData), обе кнопки заблокированы и на 3-ю страницу не перескочить.
  await nextBtn.click();
  await page2Requested;
  await expect(nav).toContainText("Страница 2 из 2");
  await expect(nextBtn).toBeDisabled();
  await expect(prevBtn).toBeDisabled();

  // Отпускаем ответ второй страницы.
  releasePage2!();
  await expect(page.getByTestId("admin-users-count")).toHaveText("Показаны 201–201 из 201");
  await expect(nav).toContainText("Страница 2 из 2");
  await expect(prevBtn).toBeEnabled();
  await expect(nextBtn).toBeDisabled();

  // Blue/green: старая копия не поддержала offset и вернула первую страницу без поля offset → показываем честные 1–200, не 201–400.
  omitOffset = true;
  await page.goto("/admin?page=2");
  await expect(page.getByTestId("admin-users-count")).toHaveText("Показаны 1–200 из 201");
  await expect(nav).toContainText("Страница 1 из 2");
  await expect(prevBtn).toBeDisabled();
});

test("админ: исчезнувшая страница клиентов автоматически переводит на последнюю существующую страницу и обновляет URL", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `admin-shrink-${unique}@test.local`, role: "admin" } });

  const makeUser = (index: number) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    email: `shrink-${index}-${unique}@test.local`,
    name: `Клиент ${index}`,
    access: "active" as const,
    role: "user" as const,
    balance: 100,
    expiring: { amount: 0, expiresAt: null },
    accessUntil: null,
    hasPassword: true,
    lastSeenAt: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    keySetId: null,
    priceMarkup: null,
    creditCurrency: null,
    creditScale: null,
  });

  const page2Users = Array.from({ length: 200 }, (_, i) => makeUser(201 + i));
  const page3Users = [makeUser(401)];
  let total = 401;

  await page.route("**/api/admin/users**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname !== "/api/admin/users" || req.method() !== "GET") {
      await route.continue();
      return;
    }
    const reqOffset = Number(url.searchParams.get("offset") ?? "0");
    if (reqOffset >= 400) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          users: total > 400 ? page3Users : [],
          total,
          limit: 200,
          offset: reqOffset,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        users: page2Users,
        total,
        limit: 200,
        offset: reqOffset,
      }),
    });
  });

  await page.goto("/admin?page=3");
  const nav = page.getByTestId("admin-users-pagination");
  await expect(nav).toContainText("Страница 3 из 3");
  await expect(page.getByTestId("admin-users-count")).toHaveText("Показаны 401–401 из 401");

  // Последний клиент на 3-й странице исчез (осталось 400 клиентов = 2 страницы): список сам откатывается на страницу 2.
  total = 400;
  await page.reload();
  await expect(page).toHaveURL(/\/admin\?page=2$/);
  await expect(nav).toContainText("Страница 2 из 2");
  await expect(page.getByTestId("admin-users-count")).toHaveText("Показаны 201–400 из 400");
  await expect(page.getByTestId("admin-user-row").first()).toContainText(`shrink-201-${unique}@test.local`);
});

test("админ: временная ошибка фонового обновления карточки не стирает черновик формы, а 404 заменяет её пустым экраном", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `draft-keep-${unique}@test.local`;
  await page.request.post("/api/test/login", { data: { email: `admin-draft-${unique}@test.local`, role: "admin" } });

  const created = await page.request.post("/api/admin/users", {
    data: { email: clientEmail, password: "пароль-клиента-1", name: "Исходное имя" },
  });
  expect(created.status()).toBe(201);
  const userId = ((await created.json()) as { user: { id: string } }).user.id;

  let getMode: "real" | "502" | "404" = "real";
  await page.route(`**/api/admin/users/${userId}`, async (route) => {
    if (route.request().method() !== "GET" || getMode === "real") {
      await route.continue();
      return;
    }
    if (getMode === "502") {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "unavailable", message: "Временный сбой связи" }),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "not_found", message: "Клиент не найден" }),
    });
  });

  await page.goto(`/admin/users/${userId}`);
  const details = page.getByTestId("admin-user-details");
  const profile = details.getByTestId("admin-client-profile");
  await expect(profile.getByLabel("Имя")).toHaveValue("Исходное имя");

  // Админ начинает править имя (не сохраняя) и параллельно начисляет кредиты.
  await profile.getByLabel("Имя").fill("Несохранённый черновик");
  getMode = "502";

  const credits = details.getByRole("form", { name: "Начисление и списание кредитов" });
  await credits.getByLabel("Сколько кредитов").fill("100");
  await credits.getByRole("button", { name: "Начислить" }).click();

  // Фоновый refetch упал с 502: сверху показан баннер с повтором, но карточка и черновик остались на месте.
  const refreshBanner = page.getByTestId("admin-user-refresh-error");
  await expect(refreshBanner).toBeVisible();
  await expect(refreshBanner).toContainText("Временный сбой связи");
  await expect(details).toBeVisible();
  await expect(profile.getByLabel("Имя")).toHaveValue("Несохранённый черновик");

  // После повтора баннер уходит, а черновик имени по-прежнему цел.
  getMode = "real";
  await refreshBanner.getByRole("button", { name: "Повторить" }).click();
  await expect(refreshBanner).toBeHidden();
  await expect(profile.getByLabel("Имя")).toHaveValue("Несохранённый черновик");

  // Если клиент удалён (404), карточка всё же заменяется экраном «Клиент не найден».
  getMode = "404";
  await credits.getByLabel("Сколько кредитов").fill("50");
  await credits.getByRole("button", { name: "Начислить" }).click();
  await expect(page.getByText("Клиент не найден")).toBeVisible();
  await expect(details).toHaveCount(0);
});
