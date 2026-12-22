import { expect, test } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Корзинка на карточке: навести, удалить без подтверждения, «Вернуть» из уведомления; удаление из просмотра
// закрывает его. Права, мягкое удаление и выдача без удалённых — в tests/integration/feed-delete.

const OLDER = "Лодка у причала на рассвете";
const NEWER = "Лиса в осеннем лесу, акварель";

test("корзинка: навести, удалить, вернуть; удаление из просмотра закрывает его", async ({ page }) => {
  const unique = `delete-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const launch = async (prompt: string) => {
    const response = await page.request.post("/api/generations", { data: launchBody({ prompt, count: 1 }) });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  };
  const older = await launch(OLDER);
  const newer = await launch(NEWER);
  await page.goto("/");
  const cards = page.getByTestId("card-ready");
  await expect(cards).toHaveCount(2, { timeout: 15_000 });

  // Корзинка появляется при наведении, в правом нижнем углу карточки.
  const card = page.locator(".feed-card").filter({ has: page.getByRole("link", { name: `Открыть: ${NEWER}` }) });
  const trash = card.getByRole("button", { name: "Удалить" });
  await expect(trash).toHaveCSS("opacity", "0");
  await card.hover();
  await expect(trash).toHaveCSS("opacity", "1");
  const [cardBox, trashBox] = [(await card.boundingBox())!, (await trash.boundingBox())!];
  expect(cardBox.x + cardBox.width - (trashBox.x + trashBox.width)).toBeLessThan(16);
  expect(cardBox.y + cardBox.height - (trashBox.y + trashBox.height)).toBeLessThan(16);
  await card.screenshot({ path: "test-results/feed-delete-card.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await card.screenshot({ path: "test-results/feed-delete-card-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Удаление — сразу, без окна подтверждения; уведомление с «Вернуть».
  const deleted = page.waitForResponse((r) => r.url().endsWith(`/api/results/${newer}`) && r.request().method() === "DELETE");
  await trash.click();
  await expect(cards).toHaveCount(1);
  await expect(page.getByText("Удалено")).toBeVisible();
  expect((await deleted).status()).toBe(200);

  const restored = page.waitForResponse((r) => r.url().endsWith(`/api/results/${newer}/restore`));
  await page.getByRole("button", { name: "Вернуть", exact: true }).click();
  expect((await restored).status()).toBe(200);
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAccessibleName(`Открыть: ${NEWER}`);

  // Перезагрузка: сервер отдаёт вернувшуюся работу.
  await page.reload();
  await expect(cards).toHaveCount(2, { timeout: 15_000 });

  // В просмотре корзинка тоже есть (на телефоне — единственное место): просмотр закрывается, карточки нет.
  await page.getByRole("link", { name: `Открыть: ${OLDER}` }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));
  await expect(page.getByTestId("viewer-delete")).toBeEnabled();
  await page.locator(".viewer__actions").screenshot({ path: "test-results/viewer-delete.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator(".viewer__actions").screenshot({ path: "test-results/viewer-delete-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
  // Перезагрузка — только после ответа сервера, иначе лента может прийти раньше удаления.
  const deletedOlder = page.waitForResponse((r) => r.url().endsWith(`/api/results/${older}`) && r.request().method() === "DELETE");
  await page.getByTestId("viewer-delete").click();
  expect((await deletedOlder).status()).toBe(200);
  await expect(page.getByTestId("viewer")).toHaveCount(0);
  await expect(cards).toHaveCount(1);
  await expect(page.getByText("Удалено")).toBeVisible();
  await page.reload();
  await expect(cards).toHaveCount(1, { timeout: 15_000 });
});

test("долгое удаление: «Удалено» с «Вернуть» появляется, когда сервер удалил, — время на возврат не уходит на ожидание", async ({ page }) => {
  const unique = `delete-slow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: NEWER, count: 1 }) });
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/results/${id}`, async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    await held;
    await route.continue();
  });
  await page.goto("/");
  const cards = page.getByTestId("card-ready");
  await expect(cards).toHaveCount(1, { timeout: 15_000 });
  await cards.first().hover();
  await page.getByRole("button", { name: "Удалить" }).click();
  await expect(cards).toHaveCount(0);
  await expect(page.getByText("Удалено")).toHaveCount(0);

  const deleted = page.waitForResponse((r) => r.url().endsWith(`/api/results/${id}`) && r.request().method() === "DELETE");
  release();
  expect((await deleted).status()).toBe(200);
  await page.getByRole("button", { name: "Вернуть", exact: true }).click();
  await expect(cards).toHaveCount(1);
});

test("неудачная работа: удаляется с «Вернуть», открывается в просмотре, «Повторить» возвращает запрос", async ({ page }) => {
  const unique = `delete-failed-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const prompt = "Шторм у маяка [fake:error]";
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt, count: 1 }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  const failed = page.getByTestId("card-failed");
  await expect(failed).toHaveCount(1, { timeout: 15_000 });

  const card = page.locator(".feed-card").filter({ has: failed });
  await card.hover();
  await card.getByRole("button", { name: "Удалить" }).click();
  await expect(failed).toHaveCount(0);
  await page.getByRole("button", { name: "Вернуть", exact: true }).click();
  await expect(failed).toHaveCount(1);

  // Просмотр: файла нет — скачать и референс выключены; «Повторить» кладёт запрос в панель.
  await failed.click();
  await expect(page).toHaveURL(new RegExp(`/r/${id}$`));
  await expect(page.getByRole("button", { name: "Скачать" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Как референс" })).toBeDisabled();
  await expect(page.getByTestId("viewer-delete")).toBeEnabled();
  await page.getByRole("button", { name: "Повторить" }).click();
  await expect(page.getByTestId("viewer")).toHaveCount(0);
  await expect(page.getByLabel("Промпт")).toHaveText(prompt);

  // Удаление из просмотра закрывает его, после перезагрузки карточки нет.
  await failed.click();
  const deleted = page.waitForResponse((r) => r.url().endsWith(`/api/results/${id}`) && r.request().method() === "DELETE");
  await page.getByTestId("viewer-delete").click();
  expect((await deleted).status()).toBe(200);
  await expect(page.getByTestId("viewer")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("card-ready").or(failed)).toHaveCount(0);
});

test("удалили на другом устройстве: открытый просмотр показывает «не найден», а не старую работу", async ({ page }) => {
  const unique = `delete-remote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ prompt: OLDER, count: 1 }) });
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  // Карточка «в работе» тоже открывается — ждём готовую: удалить можно только её.
  await page.getByTestId("card-ready").and(page.getByRole("link", { name: `Открыть: ${OLDER}` })).click({ timeout: 15_000 });
  await expect(page.getByTestId("viewer")).toBeVisible();

  expect((await page.request.delete(`/api/results/${id}`)).status()).toBe(200);
  await expect(page.getByText("Результат не найден")).toBeVisible();
  await expect(page.getByTestId("viewer")).toHaveCount(0);
});
