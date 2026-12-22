import { expect, test, type Page } from "@playwright/test";
import { withE2eDatabase } from "../helpers/e2e-database";
import { videoLaunchBody } from "../helpers/generations";

// Ограничение срока хранения видеофайлов:
// 1) в форме запуска видео и на активном видео показана подсказка о сроке хранения (и заметнее при <= 3 дней);
// 2) у просроченного видео в ленте, просмотре и на публичной странице /w/:token — постер + «Видеофайл удалён после срока хранения»,
//    без битого плеера и кнопки скачивания, а промпт, «Повторить» и «Удалить» работают как обычно.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function createReadyVideo(page: Page, label: string, prompt: string): Promise<string> {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail(label), balance: 1_000_000 } });
  const created = await page.request.post("/api/generations", { data: videoLaunchBody({ count: 1, prompt }) });
  expect(created.status(), await created.text()).toBe(201);
  const videoId = ((await created.json()) as { results: { id: string }[] }).results[0]!.id;
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/results/${videoId}`);
        if (!res.ok()) return null;
        return ((await res.json()) as { status: string }).status;
      },
      { timeout: 60_000 },
    )
    .toBe("ready");
  return videoId;
}

test("подсказка о сроке хранения видео и аккуратное состояние после удаления видеофайла", async ({ page, context }) => {
  const prompt = "океанская волна на закате";
  const videoId = await createReadyVideo(page, "video-retention", prompt);

  // Публикуем видео заранее, чтобы проверить публичную страницу после удаления видеофайла.
  const shared = await page.request.post(`/api/results/${videoId}/share`);
  expect(shared.status()).toBe(200);
  const sharePath = new URL(((await shared.json()) as { url: string }).url).pathname;

  // 1. Форма запуска видео показывает подсказку о сроке хранения.
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1);
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(page.getByTestId("prompt-video-retention")).toBeVisible();
  await expect(page.getByTestId("prompt-video-retention")).toContainText("14 дней");

  // 2. В окне просмотра активного видео видна деликатная подсказка о сроке хранения.
  await page.goto(`/r/${videoId}`);
  const retention = page.getByTestId("viewer-video-retention");
  await expect(retention).toBeVisible();
  await expect(retention).toContainText(/Хранится до \d{2}\.\d{2} — скачайте заранее/);
  await expect(retention).not.toHaveAttribute("data-urgent", "true");

  // 3. Когда осталось <= 3 дней — подсказка становится заметнее (и в ленте, и в просмотре).
  await withE2eDatabase(async (client) => {
    await client.query(`UPDATE results SET ready_at = now() - interval '12 days' WHERE id = $1`, [videoId]);
  });
  await page.goto("/");
  await expect(page.getByTestId("card-video-expiry")).toBeVisible();
  await expect(page.getByTestId("card-video-expiry")).toContainText(/До \d{2}\.\d{2}/);
  await page.goto(`/r/${videoId}`);
  await expect(page.getByTestId("viewer-video-retention")).toHaveAttribute("data-urgent", "true");

  // 4. После истечения срока хранения: видеофайл удалён, карточка с постером и параметрами остаётся.
  await withE2eDatabase(async (client) => {
    await client.query(`UPDATE results SET original_key = NULL, clip_key = NULL, file_expired_at = now() WHERE id = $1`, [videoId]);
  });

  await page.goto("/");
  const expiredBadge = page.getByTestId("card-video-expired");
  await expect(expiredBadge).toBeVisible();
  const card = page.getByTestId("card-ready");
  await expect(card.locator("img")).toHaveJSProperty("complete", true);
  await card.hover();
  // Никакого сломанного <video> клипа при наведении.
  await expect(page.locator("video")).toHaveCount(0);

  // Открываем просмотр просроченного видео.
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/r/${videoId}`));
  const viewer = page.getByTestId("viewer");
  await expect(viewer.getByTestId("viewer-video-expired")).toBeVisible();
  await expect(viewer.getByTestId("viewer-video-expired")).toContainText("Видеофайл удалён после срока хранения");
  await expect(viewer.locator("video")).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-image")).toBeVisible();
  await expect(viewer.getByRole("link", { name: /Скачать/ })).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: /Скачать|Сохранить/ })).toHaveCount(0);
  // Промпт, модель и действия («Повторить», «Удалить») работают.
  await expect(viewer.getByTestId("viewer-prompt")).toContainText(prompt);
  await expect(viewer.getByRole("button", { name: "Повторить" })).toBeVisible();
  await expect(viewer.getByTestId("viewer-delete")).toBeVisible();

  await page.screenshot({ path: "test-results/video-retention-expired-light.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/video-retention-expired-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // 5. Публичная страница /w/:token для просроченного видео: постер + пометка без битого плеера.
  const visitor = await context.browser()!.newPage();
  await visitor.goto(sharePath);
  await expect(visitor.getByTestId("share-video-expired")).toBeVisible();
  await expect(visitor.getByTestId("share-video-expired")).toContainText("Видеофайл удалён после срока хранения");
  await expect(visitor.locator("video")).toHaveCount(0);
  const shareMedia = visitor.getByTestId("share-media");
  await expect(shareMedia).toBeVisible();
  await expect.poll(() => shareMedia.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  await visitor.close();
});
