import { expect, test } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Цветная подложка просмотра на компьютере встаёт в том же кадре, что и картинка: и при открытии, и при листании.
// Она строится из пятна thumbhash, которое уже есть в данных работы, а не из миниатюры, которую ещё надо скачать.

type Shown = { id: string | null; backdrop: string; visible: boolean };

test("подложка просмотра видна сразу при открытии и при переходе к соседней работе", async ({ page }) => {
  const email = `viewer-backdrop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
  await page.request.post("/api/test/login", { data: { email, balance: 100_000 } });
  expect((await page.request.post("/api/generations", { data: launchBody({ count: 3 }) })).status()).toBe(201);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(3, { timeout: 15_000 });

  // В миг, когда в просмотр вставлена новая картинка, у подложки уже есть своя картинка — без сети.
  await page.evaluate(() => {
    const shown: Shown[] = [];
    (window as unknown as { shown: Shown[] }).shown = shown;
    new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (!(node instanceof Element)) return;
          const image = node.matches('[data-testid="viewer-image"]') ? node : node.querySelector('[data-testid="viewer-image"]');
          if (!image) return;
          const backdrop = image.closest(".viewer__stage")!.querySelector(".viewer__backdrop")!;
          const style = getComputedStyle(backdrop);
          shown.push({
            id: location.pathname,
            backdrop: style.backgroundImage,
            visible: style.display !== "none" && parseFloat(style.opacity) > 0,
          });
        });
      }
    }).observe(document.body, { subtree: true, childList: true });
  });
  const shown = () => page.evaluate(() => (window as unknown as { shown: Shown[] }).shown);

  await page.getByTestId("card-ready").first().click();
  await expect(page.getByTestId("viewer-image")).toBeVisible();
  await expect.poll(async () => (await shown()).length).toBe(1);
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await shown()).length).toBe(2);
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await shown()).length).toBe(3);

  const all = await shown();
  expect(new Set(all.map((entry) => entry.id)).size, "листание открыло другие работы").toBe(3);
  for (const entry of all) {
    expect(entry.visible, `подложка ${entry.id} видна`).toBe(true);
    expect(entry.backdrop, `подложка ${entry.id} не ждёт сети`).toMatch(/^url\("data:image\//);
  }
});
