import { expect, test } from "@playwright/test";

// Сбой отрисовки (src/app/RenderGuard.tsx): вместо белого экрана — сообщение с «Обновить», ошибка уходит в журнал.
// Сбой в просмотре не снимает остальное: «Закрыть» ведёт в студию. Решение «перезагрузить или показать сообщение» и защита
// от круга перезагрузок — в tests/unit/new-build-reload.test.ts.

test("сбой отрисовки в просмотре: сообщение с «Обновить», ошибка в журнале, студия жива", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `render-crash-${unique}@test.local`, balance: 1_000 } });
  const reports: { kind?: string; source?: string; message?: string }[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/client-errors") reports.push(request.postDataJSON());
  });
  // Сервер другой версии прислал результат без нужных просмотру полей — просмотр падает при отрисовке.
  await page.route(
    (url) => url.pathname.startsWith("/api/results/broken-result"),
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "broken-result" }) }),
  );

  await page.goto("/r/broken-result");
  const notice = page.getByTestId("render-crash");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Что-то пошло не так");
  await expect(notice.getByRole("button", { name: "Обновить" })).toBeVisible();
  await expect.poll(() => reports.some((report) => report.source === "react-render")).toBe(true);
  expect(reports.filter((report) => report.source !== "react-render"), "сбой не уходит в журнал второй раз").toEqual([]);

  await notice.getByRole("button", { name: "Закрыть" }).click();
  await expect(page.getByLabel("Промпт")).toBeVisible();
  await expect(page.getByTestId("render-crash")).toHaveCount(0);
});
