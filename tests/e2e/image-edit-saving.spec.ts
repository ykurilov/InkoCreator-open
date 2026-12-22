import { expect, test, type Locator, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { editStartData } from "../helpers/start-data";
import { animationsSettled } from "../helpers/viewer";

// «Сохранить» в «Редакторе» — в фоне: редактор закрывается сразу, в ленте работа «Сохраняю…» уже с правкой (миниатюра
// из редактора), потом она сама становится готовой — без перезагрузки. Сервер сохраняет за доли секунды, поэтому
// событие «готово» тест придерживает в браузере и отпускает, когда проверил «Сохраняю…». Сбой сохранения — карточка
// честно говорит об этом, «Вернуться к правке» открывает ту же правку. Логика сервера — в integration.

declare global {
  interface Window {
    holdReady: boolean;
    releaseReady: () => void;
    pageMarker?: number;
  }
}

/** Живые события «работа готова» копятся, пока holdReady, и приходят по releaseReady — как будто сервер считал дольше. */
async function holdReadyEvents(page: Page) {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    const held: (() => void)[] = [];
    window.holdReady = false;
    window.releaseReady = () => {
      window.holdReady = false;
      held.splice(0).forEach((deliver) => deliver());
    };
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        const add = this.addEventListener.bind(this) as (type: string, listener: (event: MessageEvent) => void, options?: unknown) => void;
        (this as { addEventListener: unknown }).addEventListener = (type: string, listener: (event: MessageEvent) => void, options?: unknown) => {
          if (type !== "result") return add(type, listener, options);
          add(
            type,
            (event) => {
              const ready = (JSON.parse(event.data as string) as { status: string }).status !== "pending";
              if (window.holdReady && ready) held.push(() => listener(event));
              else listener(event);
            },
            options,
          );
        };
      }
    };
  });
}

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Кот на подоконнике" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

/** Средняя яркость картинки на экране (0–255). */
const brightnessOf = (image: Locator) =>
  image.evaluate((element: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d")!;
    context.drawImage(element, 0, 0, 32, 32);
    const { data } = context.getImageData(0, 0, 32, 32);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
    return sum / (data.length / 4);
  });

async function shoot(page: Page, name: string) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Смена темы — плавными переходами цвета: снимок, когда они закончились, а не через паузу. Крутилки не ждём.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() =>
      document.getAnimations().every((animation) => !(animation instanceof CSSTransition) || animation.playState !== "running"),
    );
    await page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

async function touchDrag(page: Page, target: Locator, dx: number) {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: x + (dx * i) / 6, y, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** «Сохраняю…» в ленте: правка (светлее исходной), а не оригинал; потом — готовая работа, страница та же. */
async function expectSavingThenReady(page: Page, sourceCard: Locator, name: string) {
  const pending = page.getByTestId("card-pending");
  await expect(pending).toHaveCount(1);
  await expect(pending).toContainText("Сохраняю…");
  await expect(pending.getByRole("status", { name: "Идёт сохранение" })).toBeVisible();
  const preview = page.getByTestId("card-saving-preview");
  await expect(preview).toHaveJSProperty("complete", true);
  expect(await preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect(await brightnessOf(preview)).toBeGreaterThan((await brightnessOf(sourceCard.locator("img").first())) + 10);
  await shoot(page, name);

  await page.evaluate(() => window.releaseReady());
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  await expect(page.getByTestId("card-ready")).toHaveCount(2);
  expect(await page.evaluate(() => window.pageMarker)).toBe(1);
}

test("компьютер: «Сохранить» отпускает сразу — «Сохраняю…» с правкой в ленте, потом готовая работа без перезагрузки", async ({ page }) => {
  await holdReadyEvents(page);
  const source = await readyImage(page, "bg-save");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.evaluate(() => (window.pageMarker = 1));

  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await editor.getByTestId("adjust-exposure").fill("70");
  await page.evaluate(() => (window.holdReady = true));
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохраняю — правка уже в ленте");

  // Пока сохраняется — человек свободен: закрыл просмотр, открыл другую картинку и вернулся.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("viewer")).toBeHidden();
  const sourceCard = page.getByTestId("card-ready");
  await sourceCard.click();
  await expect(page.getByTestId("viewer-image")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("viewer")).toBeHidden();

  await expectSavingThenReady(page, sourceCard, "desktop-saving");
});

test("телефон: касания — «Сохраняю…» с правкой в ленте, потом готовая работа @phone-only @phone", async ({ page }) => {
  await holdReadyEvents(page);
  const source = await readyImage(page, "bg-save-phone");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.evaluate(() => (window.pageMarker = 1));

  await page.getByTestId("viewer-more").tap();
  await page.getByRole("button", { name: "Редактировать" }).tap();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await animationsSettled(page);
  const exposure = editor.getByTestId("adjust-exposure");
  await touchDrag(page, exposure, (await exposure.boundingBox())!.width * 0.3);
  await expect.poll(async () => Number(await exposure.inputValue())).toBeGreaterThan(50);
  await page.evaluate(() => (window.holdReady = true));
  await editor.getByTestId("editor-save").tap();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохраняю — правка уже в ленте");

  await page.getByRole("button", { name: "Закрыть" }).first().tap();
  await expect(page.getByTestId("viewer")).toBeHidden();
  await expectSavingThenReady(page, page.getByTestId("card-ready"), "phone-saving");
});

test("сохранение не удалось — карточка говорит об этом без «Кредиты вернулись»; «Вернуться к правке» открывает ту же правку", async ({ page }) => {
  const source = await readyImage(page, "bg-save-failed");
  // Настоящая правка, а сбой её сохранения — подменой ответов: сервер сбой проверяет в integration.
  const saved = await page.request.post("/api/image-edits", { data: { clientId: crypto.randomUUID(), sourceResultId: source, recipe: { v: 2, global: { exposure: 40 } } } });
  expect(saved.status()).toBe(201);
  const { result } = (await saved.json()) as { result: { id: string; generationId: string } };
  await expect.poll(async () => ((await (await page.request.get(`/api/results/${result.id}`)).json()) as { status: string }).status).toBe("ready");
  const ready = await (await page.request.get(`/api/results/${result.id}`)).json();
  const failed = { ...ready, status: "failed", thumbUrl: null, previewUrl: null, thumbhash: null, failure: { code: "invalid_request", message: "Не получилось сохранить правку" } };
  await page.route(`**/api/results/${result.id}`, (route) => route.fulfill({ json: failed }));
  // Первая страница ленты приходит в стартовом ответе — в самой странице или запросом.
  await editStartData(page, (body) => ({ ...body, feed: { ...body.feed, items: body.feed.items.map((item) => (item.id === result.id ? failed : item)) } }));

  await page.goto("/");
  const card = page.getByTestId("card-failed");
  await expect(card).toContainText("Не получилось сохранить правку");
  await expect(card).toContainText("Вернуться к правке");
  await expect(card).not.toContainText("Кредиты вернулись");
  await card.click();
  await page.getByTestId("viewer-edit-again").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId("adjust-exposure")).toHaveValue("40");
});
