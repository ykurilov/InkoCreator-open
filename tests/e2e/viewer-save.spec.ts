import { expect, test, type Page } from "@playwright/test";
import { launchBody, videoLaunchBody } from "../helpers/generations";

// «Сохранить» на iPhone: окно «Поделиться» с файлом, откуда он уходит в «Фото». Окна в тестовом браузере нет —
// подменяем navigator.share и смотрим, какой файл ему пришёл. Телефон — полноэкранный просмотр; WebKit с шириной
// компьютера — обычный просмотр, как на iPad. Скачивание на компьютере — в viewer.spec.ts.

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

test.use({ userAgent: IPHONE_UA });

type Shared = { name: string; type: string; head: number[] };

/** Окно «Поделиться» понарошку: запоминает файлы страницы; первые `refuse` вызовов за вкладку — «касание истекло». */
async function fakeShareSheet(page: Page, refuse = 0) {
  await page.addInitScript((refuseFirst) => {
    const shared: Shared[] = [];
    Object.assign(window, { __shared: shared });
    Object.defineProperty(navigator, "canShare", { configurable: true, value: (data: ShareData) => (data.files?.length ?? 0) > 0 });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async (data: ShareData) => {
        const refused = Number(sessionStorage.getItem("fake-share-refused") ?? 0);
        if (refused < refuseFirst) {
          sessionStorage.setItem("fake-share-refused", String(refused + 1));
          throw new DOMException("нужно касание", "NotAllowedError");
        }
        const file = data.files![0]!;
        shared.push({ name: file.name, type: file.type, head: [...new Uint8Array(await file.slice(0, 8).arrayBuffer())] });
      },
    });
  }, refuse);
}

const sharedFiles = (page: Page) => page.evaluate(() => (window as unknown as { __shared: Shared[] }).__shared);

async function login(page: Page, prefix: string) {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
}

async function launch(page: Page, body: unknown): Promise<string> {
  const response = await page.request.post("/api/generations", { data: body });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
}

/**
 * Переход на страницу работы. WebKit иногда перебивает его навигацией на текущий адрес, если страница только что
 * открылась (подделка провайдера готовит работы почти сразу) — тогда переходим ещё раз.
 */
async function openPage(page: Page, url: string) {
  await expect(async () => {
    await page.goto(url);
  }).toPass({ timeout: 15_000 });
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

test("iPhone: «Сохранить» отдаёт окну «Поделиться» картинку PNG (истекшее касание — повтор уведомлением), видео — MP4 @phone-only @phone @webkit", async ({ page }) => {
  await fakeShareSheet(page, 1);
  await login(page, "viewer-save");
  const image = await launch(page, launchBody({ prompt: "Маяк на скале", count: 1 }));
  const video = await launch(page, videoLaunchBody({ prompt: "Волна у маяка" }));
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 30_000 });

  // Картинка грузится, пока на неё смотрят: касание сразу открывает окно. Подделка провайдера отдаёт WEBP — «Фото» получает PNG.
  const preloaded = page.waitForResponse((response) => response.url().endsWith(`/api/results/${image}/download?for=photos`));
  await openPage(page, `/r/${image}`);
  await preloaded;
  const viewer = page.getByTestId("viewer");
  await expect(viewer.getByRole("link", { name: "Скачать" })).toHaveCount(0);
  const save = viewer.getByRole("button", { name: "Сохранить PNG", exact: true });
  await save.click();
  // Первый вызов подделка отклоняет как «касание истекло»: просим нажать ещё раз уведомлением.
  const again = page.getByRole("button", { name: "Сохранить", exact: true }).and(page.locator(".yk-toast__action"));
  await expect(again).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: `test-results/viewer-save-again-${test.info().project.name}.png` });
  await again.click();
  await expect.poll(() => sharedFiles(page)).toHaveLength(1);
  const [picture] = await sharedFiles(page);
  expect(picture!.type).toBe("image/png");
  expect(picture!.name).toMatch(new RegExp(`^inkocreator-\\d{4}-\\d{2}-\\d{2}-${image}\\.png$`));
  expect(picture!.head).toEqual(PNG_SIGNATURE);

  // Видео — по касанию, без уведомлений: окно открывается сразу после загрузки. Новая страница — журнал подделки с нуля.
  await openPage(page, `/r/${video}`);
  await expect(page.getByTestId("viewer-video")).toBeVisible();
  await viewer.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect.poll(() => sharedFiles(page)).toHaveLength(1);
  const [clip] = await sharedFiles(page);
  expect(clip!.type).toBe("video/mp4");
  expect(clip!.name).toMatch(new RegExp(`^inkocreator-\\d{4}-\\d{2}-\\d{2}-${video}\\.mp4$`));
  expect(String.fromCharCode(...clip!.head.slice(4, 8))).toBe("ftyp");
});
