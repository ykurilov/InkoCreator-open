import { expect, test, type Page } from "@playwright/test";

const uniqueEmail = (label: string) =>
  `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, role: "user" | "admin") {
  const response = await page.request.post("/api/test/login", { data: { email: uniqueEmail(role), role } });
  expect(response.ok()).toBe(true);
}

test("клиент: вкладка ИИ-агента скрыта, старая ссылка возвращает в настройки", async ({ page }) => {
  await signIn(page, "user");
  await page.goto("/settings/mcp");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("settings-appearance")).toBeVisible();
  await expect(page.getByRole("link", { name: "ИИ-агент" })).toHaveCount(0);
  await expect(page.getByTestId("settings-mcp-key")).toHaveCount(0);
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
