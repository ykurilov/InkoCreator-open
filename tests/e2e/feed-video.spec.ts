import { expect, test, type Page } from "@playwright/test";
import { launchBody, videoLaunchBody } from "../helpers/generations";

// V7 «Видео в ленте» на подделке провайдера: до наведения не скачан ни один клип или mp4 (главный принцип — скорость),
// наведение ставит поверх постера <video> без звука и он играет, уход убирает тег; вкладки «Все / Изображения / Видео /
// Избранное»; у картинки «Как первый кадр». Телефон: касание открывает просмотр, в ленте нет <video>.
// Порядок вкладок, курсоры и кэш — в tests/integration/feed-tabs и unit-тестах; здесь — что части работают вместе.

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

/** Вход, одна картинка и одно видео; ждём, пока оба готовы. Возвращает id результатов. */
async function signInWithImageAndVideo(page: Page, label: string): Promise<{ imageId: string; videoId: string }> {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail(label), balance: 1_000_000 } });
  const image = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "яблоко на столе" }) });
  expect(image.status()).toBe(201);
  const video = await page.request.post("/api/generations", { data: videoLaunchBody({ count: 1, prompt: "волна накатывает на берег" }) });
  expect(video.status()).toBe(201);
  const imageId = ((await image.json()) as { results: { id: string }[] }).results[0]!.id;
  const videoId = ((await video.json()) as { results: { id: string }[] }).results[0]!.id;
  await expect
    .poll(
      async () => {
        const body = (await (await page.request.get("/api/feed")).json()) as { items: { status: string }[] };
        return body.items.filter((item) => item.status === "ready").length;
      },
      { timeout: 60_000 },
    )
    .toBe(2);
  return { imageId, videoId };
}

/** Запросы клипов и mp4: любой файл .mp4 из хранилища. */
function watchVideoRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (/\.mp4$/i.test(new URL(request.url()).pathname) || request.resourceType() === "media") urls.push(request.url());
  });
  return urls;
}

const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const videoCard = (page: Page) => page.getByTestId("card-ready").filter({ has: page.getByTestId("card-duration") });
const imageCard = (page: Page) => page.getByTestId("card-ready").filter({ hasNot: page.getByTestId("card-duration") });

test("наведение: до него ни одного клипа, при наведении <video> без звука играет, при уходе тега нет", async ({ page }) => {
  await signInWithImageAndVideo(page, "hover");
  const requests = watchVideoRequests(page);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2);
  await expect(videoCard(page).locator("img")).toHaveJSProperty("complete", true);

  // Главный принцип: пока не навели, ни клипа, ни mp4, ни тега <video>.
  await page.waitForLoadState("networkidle");
  expect(requests).toEqual([]);
  await expect(page.locator("video")).toHaveCount(0);

  // Наведение: поверх постера появляется <video> без звука, с повтором, без предзагрузки.
  const card = videoCard(page);
  const startedAt = Date.now();
  await card.hover();
  const video = card.locator("video");
  await expect(video).toHaveCount(1);
  await expect(video).toHaveJSProperty("muted", true);
  await expect(video).toHaveJSProperty("loop", true);
  await expect(video).toHaveAttribute("playsinline", "");
  await expect(video).toHaveAttribute("preload", "none");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0), { timeout: 5_000 }).toBe(true);
  // Видео играет меньше чем через секунду после наведения (FR-017); запас на нагруженный iMac.
  expect(Date.now() - startedAt).toBeLessThan(2_500);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((url) => /clip/.test(new URL(url).pathname))).toBe(true);

  // Сам клип, а не оригинал: ни одного запроса за «original».
  expect(requests.some((url) => /original/.test(new URL(url).pathname))).toBe(false);

  // Постер под видео остаётся: тег лежит поверх картинки, а не вместо неё.
  await expect(card.locator("img")).toHaveCount(1);
  await page.screenshot({ path: "test-results/feed-video.png" });

  // Уход: тега нет совсем (загрузка оборвана).
  await page.mouse.move(2, 2);
  await expect(page.locator("video")).toHaveCount(0);

  // У картинки наведение <video> не создаёт.
  await imageCard(page).hover();
  await expect(page.locator("video")).toHaveCount(0);

  await page.emulateMedia({ colorScheme: "dark" });
  await card.hover();
  await expect(card.locator("video")).toHaveCount(1);
  await page.screenshot({ path: "test-results/feed-video-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
});

test("вкладки: «Все», «Изображения», «Видео», «Избранное»", async ({ page }) => {
  const { imageId, videoId } = await signInWithImageAndVideo(page, "tabs");
  const requests = watchVideoRequests(page);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2);

  // Порядок вкладок по FR-016: «Все», «Изображения», «Видео», «Избранное». «От агента» в ленте убрана.
  await expect(page.getByRole("tablist", { name: "Фильтр ленты" }).getByRole("tab")).toHaveCount(4);
  const lefts = await Promise.all(["Все", "Изображения", "Видео", "Избранное"].map(async (name) => (await tab(page, name).boundingBox())!.x));
  expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
  await expect(tab(page, "Все")).toContainText("2");

  await tab(page, "Видео").click();
  await expect(page).toHaveURL(/\?tab=videos$/);
  await expect(page.getByTestId("card-ready")).toHaveCount(1);
  await expect(videoCard(page)).toHaveCount(1);
  await expect(tab(page, "Видео")).toContainText("1");

  await tab(page, "Изображения").click();
  await expect(page).toHaveURL(/\?tab=images$/);
  await expect(page.getByTestId("card-ready")).toHaveCount(1);
  await expect(page.getByTestId("card-duration")).toHaveCount(0);

  // Избранное: видео и картинка вместе.
  expect((await page.request.put(`/api/results/${videoId}/favorite`)).ok()).toBe(true);
  expect((await page.request.put(`/api/results/${imageId}/favorite`)).ok()).toBe(true);
  await tab(page, "Избранное").click();
  await expect(page.getByTestId("card-ready")).toHaveCount(2);

  await tab(page, "Все").click();
  await expect(page).not.toHaveURL(/tab=/);
  await expect(page.getByTestId("card-ready")).toHaveCount(2);

  // Вкладки клипов не скачивают.
  expect(requests).toEqual([]);

  // Адрес вкладки открывается сразу.
  await page.goto("/?tab=videos");
  await expect(tab(page, "Видео")).toHaveAttribute("aria-selected", "true");
  await expect(videoCard(page)).toHaveCount(1);
});

test("у картинки «Как первый кадр» и «Как последний кадр»; у видео их нет", async ({ page }) => {
  await signInWithImageAndVideo(page, "frames");
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2);

  await imageCard(page).hover();
  await expect(page.getByRole("button", { name: "Как референс" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Как последний кадр" })).toHaveCount(1);

  // Картинки подделки мелкие (128 px): модель видео по умолчанию их не берёт. Причина — тостом, панель не меняется.
  await expect(page.getByRole("radio", { name: "Изображение" })).toBeChecked();
  await page.getByRole("button", { name: "Как первый кадр" }).click();
  await expect(page.getByText(/Кадр слишком маленький для/)).toBeVisible();
  await expect(page.getByRole("radio", { name: "Изображение" })).toBeChecked();
  await expect(page.getByTestId("frame-slots")).toHaveCount(0);

  // Veo 3.1 Fast мелкие кадры принимает. Модель выбрана в «Видео», панель вернулась в «Изображение».
  await page.getByRole("radio", { name: "Видео" }).click();
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Veo 3.1 Fast", { exact: true }).click();
  await page.getByRole("radio", { name: "Изображение" }).click();

  // «Как первый кадр»: панель переключается на «Видео», картинка встаёт на место первого кадра.
  await imageCard(page).hover();
  await page.getByRole("button", { name: "Как первый кадр" }).click();
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  const first = page.getByTestId("frame-slot-first");
  await expect(first).toHaveAttribute("data-state", "filled");
  await expect(first.locator("img")).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "empty");

  // «Как последний кадр» занимает второе место; первый остаётся.
  await imageCard(page).hover();
  await page.getByRole("button", { name: "Как последний кадр" }).click();
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "filled");
  await expect(first).toHaveAttribute("data-state", "filled");
  await page.screenshot({ path: "test-results/feed-video-frames.png" });

  // У видео кнопок «Как …» в ленте нет: его кадр берётся в просмотре (V6).
  await videoCard(page).hover();
  await expect(page.locator(".feed-card", { has: page.getByTestId("card-duration") }).getByRole("button", { name: /^Как / })).toHaveCount(0);
});

test("телефон: касание открывает просмотр, в ленте нет <video> и клипы не скачиваются @phone-only", async ({ page }) => {
  const { videoId } = await signInWithImageAndVideo(page, "phone");
  const requests = watchVideoRequests(page);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2);
  await page.waitForLoadState("networkidle");

  await expect(page.locator("video")).toHaveCount(0);
  await videoCard(page).tap();
  await expect(page).toHaveURL(new RegExp(`/r/${videoId}`));
  // Лента телефона клипов не качает; просмотр (V6) волен брать свой файл.
  expect(requests.filter((url) => /clip/.test(new URL(url).pathname))).toEqual([]);

  await page.goBack();
  await expect(page.getByTestId("card-ready")).toHaveCount(2);
  await expect(page.locator("video")).toHaveCount(0);
  await page.screenshot({ path: "test-results/feed-video-phone.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/feed-video-phone-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
});
