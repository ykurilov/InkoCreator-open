import { expect, test } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Лимит работ одновременно (MAX_ACTIVE_WORKS) в панели: кнопка не молчит, промпт не пропадает.
// Счёт, граница, гонка и освобождение мест — в tests/integration/active-limit.test.ts.
// Сервер подтверждения (второй) работает с лимитом по умолчанию — 8; основной поднимает его для наполнения ленты.

const secondPort = Number(process.env.E2E_PORT ?? 3210) + 1;
test.use({ baseURL: `http://127.0.0.1:${secondPort}` });

test("8 в работе — «Создать» объясняет, сколько в работе, и промпт остаётся", async ({ page }) => {
  const email = `limit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 100_000 } });
  // Задачи подделки, которые не заканчиваются: места заняты всё время теста.
  for (let i = 0; i < 2; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: `[fake:hang] занято ${i}` }) });
    expect(response.status()).toBe(201);
  }

  await page.goto("/");
  await expect(page.getByTestId("card-pending")).toHaveCount(8);
  const prompt = page.getByLabel("Промпт");
  await prompt.fill("Лиса в осеннем лесу, акварель");
  await page.getByTestId("run-button").click();

  await expect(page.locator(".yk-toast")).toContainText("Сейчас в работе 8 из 8 картинок и видео");
  await expect(prompt).toHaveText("Лиса в осеннем лесу, акварель");
  await expect(page.getByTestId("card-pending")).toHaveCount(8);
});
