import { expect, test, type Page } from "@playwright/test";

const uniqueEmail = (label: string) =>
  `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, role: "user" | "admin", options: { mcpEnabled?: boolean } = {}) {
  const response = await page.request.post("/api/test/login", { data: { email: uniqueEmail(role), role, ...options } });
  expect(response.ok()).toBe(true);
}

test("клиент с mcpEnabled=false (по умолчанию): вкладка ИИ-агента скрыта, старая ссылка возвращает в настройки", async ({ page }) => {
  await signIn(page, "user");
  await page.goto("/settings/mcp");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("settings-appearance")).toBeVisible();
  await expect(page.getByRole("link", { name: "ИИ-агент" })).toHaveCount(0);
  await expect(page.getByTestId("settings-mcp-key")).toHaveCount(0);
});

test("клиент с mcpEnabled=true: вкладка ИИ-агента видна, создание, перевыпуск и отзыв ключа работают", async ({ page }) => {
  await signIn(page, "user", { mcpEnabled: true });
  await page.goto("/settings/mcp");

  const nav = page.getByRole("navigation", { name: "Разделы настроек" });
  const mcpTab = nav.getByRole("link", { name: "ИИ-агент" });
  await expect(mcpTab).toBeVisible();
  await expect(mcpTab).toHaveAttribute("aria-current", "page");

  await page.getByTestId("mcp-create-token").click();
  const firstToken = (await page.getByTestId("mcp-fresh-token-value").textContent())?.trim() ?? "";
  expect(firstToken).toMatch(/^inko_/);

  await page.getByTestId("mcp-rotate-token").click();
  const rotateDialog = page.getByRole("dialog", { name: "Перевыпустить ключ?" });
  await expect(rotateDialog).toBeVisible();
  await page.getByTestId("mcp-confirm-rotate").click();
  await expect(rotateDialog).toBeHidden();
  await expect(page.getByTestId("mcp-fresh-token-value")).not.toHaveText(firstToken);
  const secondToken = (await page.getByTestId("mcp-fresh-token-value").textContent())?.trim() ?? "";
  expect(secondToken).toMatch(/^inko_/);
  expect(secondToken).not.toBe(firstToken);

  await page.getByTestId("mcp-revoke-token").click();
  const revokeDialog = page.getByRole("dialog", { name: "Отозвать ключ?" });
  await expect(revokeDialog).toBeVisible();
  await page.getByTestId("mcp-confirm-revoke").click();
  await expect(revokeDialog).toBeHidden();
  await expect(page.getByTestId("mcp-create-token")).toBeVisible();
});

test("админ включает и выключает MCP клиенту при создании и в карточке — у клиента появляется вкладка и отзывается ключ", async ({ browser, page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const clientEmail = `mcp-client-${unique}@test.local`;
  const clientPassword = "пароль-mcp-клиента-1";

  await signIn(page, "admin");
  await page.goto("/admin");

  // 1. Создание клиента сразу с включённым MCP.
  await page.getByRole("button", { name: "Новый клиент" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Почта нового клиента").fill(clientEmail);
  await dialog.getByLabel("Пароль", { exact: true }).fill(clientPassword);
  const createSwitch = dialog.getByTestId("create-client-mcp-switch");
  await expect(createSwitch).toHaveAttribute("aria-checked", "false");
  await createSwitch.click();
  await expect(createSwitch).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("button", { name: "Создать" }).click();
  await dialog.getByRole("button", { name: "Открыть карточку клиента" }).click();

  const details = page.getByTestId("admin-user-details");
  const profile = details.getByTestId("admin-client-profile");
  const cardSwitch = profile.getByTestId("admin-client-mcp-switch");
  await expect(cardSwitch).toHaveAttribute("aria-checked", "true");
  await expect(details.getByText("MCP", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 1150 });
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await cardSwitch.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/shots/admin-client-mcp-${theme}.png` });
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Выключаем MCP в карточке, чтобы проверить включение из карточки.
  await cardSwitch.click();
  await expect(cardSwitch).toHaveAttribute("aria-checked", "false");
  await profile.getByRole("button", { name: "Сохранить" }).click();
  await expect(details.getByText("MCP", { exact: true })).toHaveCount(0);

  // 2. Клиент заходит в свою сессию — вкладки нет, /settings/mcp редиректит в /settings.
  const clientContext = await browser.newContext();
  const client = await clientContext.newPage();
  try {
    await client.goto("/");
    await client.getByLabel("Почта").fill(clientEmail);
    await client.getByLabel("Пароль", { exact: true }).fill(clientPassword);
    await client.getByRole("button", { name: "Войти" }).click();
    await expect(client.getByTestId("app-shell")).toBeVisible();

    await client.goto("/settings/mcp");
    await expect(client).toHaveURL(/\/settings$/);
    await expect(client.getByRole("link", { name: "ИИ-агент" })).toHaveCount(0);

    // 3. Админ включает MCP в карточке → у клиента появляется вкладка, и он выпускает рабочий ключ.
    await cardSwitch.click();
    await expect(cardSwitch).toHaveAttribute("aria-checked", "true");
    await profile.getByRole("button", { name: "Сохранить" }).click();
    await expect(details.getByText("MCP", { exact: true })).toBeVisible();

    await client.goto("/settings/mcp");
    await expect(client).toHaveURL(/\/settings\/mcp$/);
    await expect(client.getByRole("link", { name: "ИИ-агент" })).toBeVisible();
    await client.getByTestId("mcp-create-token").click();
    const token = (await client.getByTestId("mcp-fresh-token-value").textContent())?.trim() ?? "";
    expect(token).toMatch(/^inko_/);

    const pingOk = await client.request.post("/mcp", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      data: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(pingOk.status()).toBe(200);

    // 4. Админ выключает MCP → у клиента вкладка пропадает, а старый ключ сразу отвечает 401 на /mcp.
    await cardSwitch.click();
    await expect(cardSwitch).toHaveAttribute("aria-checked", "false");
    await profile.getByRole("button", { name: "Сохранить" }).click();
    await expect(details.getByText("MCP", { exact: true })).toHaveCount(0);

    const pingRevoked = await client.request.post("/mcp", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      data: { jsonrpc: "2.0", id: 2, method: "ping" },
    });
    expect(pingRevoked.status()).toBe(401);

    await client.goto("/settings/mcp");
    await expect(client).toHaveURL(/\/settings$/);
    await expect(client.getByRole("link", { name: "ИИ-агент" })).toHaveCount(0);
  } finally {
    await clientContext.close();
  }
});

test("админ: создание, переключение клиентов, перезагрузка, перевыпуск и отзыв личного MCP-ключа", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/settings/mcp");

  const nav = page.getByRole("navigation", { name: "Разделы настроек" });
  const mcpTab = nav.getByRole("link", { name: "ИИ-агент" });
  await expect(mcpTab).toBeVisible();
  await expect(mcpTab).toHaveAttribute("aria-current", "page");

  await expect(page.getByTestId("settings-mcp-key")).toBeVisible();
  await expect(page.getByTestId("mcp-create-token")).toBeVisible();

  // 1. Создание ключа — показывается полный ключ и подставляется во все 4 сниппета.
  await page.getByTestId("mcp-create-token").click();

  const freshBox = page.getByTestId("mcp-fresh-token");
  await expect(freshBox).toBeVisible();
  const firstToken = (await page.getByTestId("mcp-fresh-token-value").textContent())?.trim() ?? "";
  expect(firstToken).toMatch(/^inko_/);

  const snippet = page.getByTestId("mcp-snippet");
  const picker = page.getByTestId("mcp-client-picker");

  await expect(snippet).toContainText("claude mcp add --transport http inkocreator");
  await expect(snippet).toContainText(`Authorization: Bearer ${firstToken}`);

  await picker.getByText("Codex", { exact: true }).click();
  await expect(snippet).toContainText("[mcp_servers.inkocreator]");
  await expect(snippet).toContainText(`Bearer ${firstToken}`);

  await picker.getByText("Cursor", { exact: true }).click();
  const cursorRaw = (await snippet.textContent()) ?? "";
  expect(JSON.parse(cursorRaw).mcpServers.inkocreator.headers.Authorization).toBe(`Bearer ${firstToken}`);

  await picker.getByText("Antigravity", { exact: true }).click();
  const antigravityRaw = (await snippet.textContent()) ?? "";
  const antigravityJson = JSON.parse(antigravityRaw);
  expect(antigravityJson.mcpServers.inkocreator.serverUrl).toBeTruthy();
  expect(antigravityJson.mcpServers.inkocreator.headers.Authorization).toBe(`Bearer ${firstToken}`);

  // 2. После перезагрузки полный ключ скрыт, остаётся статус, префикс и плейсхолдер в сниппете.
  await page.reload();
  await expect(page.getByTestId("mcp-fresh-token")).toHaveCount(0);
  await expect(page.getByTestId("settings-mcp-key")).toContainText("Ключ активен");
  await expect(page.getByTestId("mcp-token-prefix")).toContainText("inko_");
  await expect(snippet).toContainText("ВАШ_КЛЮЧ_INKOCREATOR");
  await expect(snippet).not.toContainText(firstToken);

  // 3. Перевыпуск ключа через диалог подтверждения — появляется новый токен.
  await page.getByTestId("mcp-rotate-token").click();
  const rotateDialog = page.getByRole("dialog", { name: "Перевыпустить ключ?" });
  await expect(rotateDialog).toBeVisible();
  await page.getByTestId("mcp-confirm-rotate").click();
  await expect(rotateDialog).toBeHidden();

  await expect(freshBox).toBeVisible();
  const secondToken = (await page.getByTestId("mcp-fresh-token-value").textContent())?.trim() ?? "";
  expect(secondToken).toMatch(/^inko_/);
  expect(secondToken).not.toBe(firstToken);
  await expect(snippet).toContainText(`Bearer ${secondToken}`);

  // 4. Отзыв ключа через диалог подтверждения — возвращается кнопка создания.
  await page.getByTestId("mcp-revoke-token").click();
  const revokeDialog = page.getByRole("dialog", { name: "Отозвать ключ?" });
  await expect(revokeDialog).toBeVisible();
  await page.getByTestId("mcp-confirm-revoke").click();
  await expect(revokeDialog).toBeHidden();

  await expect(page.getByTestId("mcp-create-token")).toBeVisible();
  await expect(page.getByTestId("mcp-fresh-token")).toHaveCount(0);
  await expect(page.getByTestId("mcp-token-prefix")).toHaveCount(0);
});
