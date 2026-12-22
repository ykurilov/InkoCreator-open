import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Вход в студию за один круг до сервера: стартовый ответ приходит в самой странице (server/http/studio-page.ts).

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signIn(page: Page, email: string, balance = 0) {
  expect((await page.request.post("/api/test/login", { data: { email, balance } })).ok()).toBe(true);
}

async function launchWork(page: Page, prompt: string) {
  expect((await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt }) })).status()).toBe(201);
}

test("сменили аккаунт или вышли — страница показывает только своё", async ({ page }) => {
  await signIn(page, uniqueEmail("entry-first"), 1_000_000);
  await launchWork(page, "работа первого");
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  // Второй аккаунт без работ: лента первого на экране не остаётся.
  await signIn(page, uniqueEmail("entry-second"));
  await page.reload();
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await expect(page.getByTestId("feed-empty")).toBeVisible();
  await expect(page.getByTestId("card-ready")).toHaveCount(0);

  await page.request.post("/api/test/logout");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Вход в InkoCreator" })).toBeVisible();
  await expect(page.getByTestId("app-shell")).toHaveCount(0);
  await expect(page.locator("#yk-bootstrap")).toHaveCount(0);
});
