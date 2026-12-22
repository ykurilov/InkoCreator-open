import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { launchBody, videoLaunchBody } from "../helpers/generations";
import { editStartData } from "../helpers/start-data";
import { PHONE_VIEWER_ACTIONS, animationsSettled, expectMainActionsReachable, expectReachable, expectTouchTargets } from "../helpers/viewer";

// US3 на подделке провайдера: просмотр, копирование запроса, «Повторить», скачивание, избранное, листание.
// Избранное с откатом, соседи по вкладкам и чужие результаты — в tests/unit/viewer-actions и tests/integration/feed-results.

const OLDER = "Старый маяк на скале, масло";
const NEWER = "Маяк ночью под звёздами, масло";

/** Вход и две готовые генерации по одному варианту: сначала OLDER, потом NEWER. */
async function twoResults(page: Page, prefix: string): Promise<{ newer: string; older: string }> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const launch = async (prompt: string) => {
    const response = await page.request.post("/api/generations", { data: launchBody({ prompt, count: 1 }) });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  };
  const older = await launch(OLDER);
  const newer = await launch(NEWER);
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
  return { newer, older };
}

test("просмотр: детали, копирование, листание, избранное, скачивание, «Повторить»", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { newer, older } = await twoResults(page, "viewer");

  await page.getByTestId("card-ready").first().click();
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  const viewer = page.getByTestId("viewer");
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("viewer-prompt")).toHaveText(NEWER);
  await expect(viewer).toContainText("GPT Image 2.5 Flare");
  await expect(viewer).toContainText("1:1");
  await expect(page.getByTestId("viewer-cost")).toContainText(/\d/);

  await page.getByRole("button", { name: "Скопировать промпт" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(NEWER);

  await page.screenshot({ path: "test-results/viewer.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/viewer-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Листание: новее слева, старше справа.
  await expect(page.getByRole("button", { name: "Предыдущий" })).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));
  await expect(page.getByTestId("viewer-prompt")).toHaveText(OLDER);
  // Стрелка после клика мышью не зажигает рамку фокуса ни на одной кнопке.
  expect(await page.evaluate(() => document.querySelector(".viewer :focus-visible")?.outerHTML ?? null)).toBeNull();
  await expect(page.getByRole("button", { name: "Следующий" })).toBeDisabled();
  // Нажатая стрелка не уезжает из-под курсора: иначе кнопку отпускают мимо и клик теряется.
  const prevButton = page.getByRole("button", { name: "Предыдущий" });
  const box = (await prevButton.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const pressed = (await prevButton.boundingBox())!;
  expect(Math.abs(pressed.y + pressed.height / 2 - (box.y + box.height / 2))).toBeLessThan(2);
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));

  // Избранное туда и обратно; состояние сохраняется на сервере.
  const heart = page.getByTestId("viewer-favorite");
  await heart.click();
  await expect(heart).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await (await page.request.get(`/api/results/${newer}`)).json()).isFavorite).toBe(true);
  await page.reload();
  await expect(page.getByTestId("viewer-favorite")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("viewer-favorite").click();
  await expect(page.getByTestId("viewer-favorite")).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await (await page.request.get(`/api/results/${newer}`)).json()).isFavorite).toBe(false);

  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Скачать" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(new RegExp(`^inkocreator-\\d{4}-\\d{2}-\\d{2}-${newer}\\.webp$`));

  await page.getByRole("button", { name: "Повторить" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByLabel("Промпт")).toHaveText(NEWER);
});

/** Пальцы через протокол браузера: настоящие касания, как на телефоне, в том числе двумя пальцами. */
type Finger = { x: number; y: number };
async function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", fingers: Finger[]) {
  await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: fingers.map((f, id) => ({ x: f.x, y: f.y, id })) });
}
async function pinch(cdp: CDPSession, at: Finger, fromGap: number, toGap: number) {
  const fingers = (gap: number) => [{ x: at.x - gap / 2, y: at.y }, { x: at.x + gap / 2, y: at.y }];
  await touch(cdp, "touchStart", fingers(fromGap));
  for (let step = 1; step <= 10; step++) await touch(cdp, "touchMove", fingers(fromGap + ((toGap - fromGap) * step) / 10));
  await touch(cdp, "touchEnd", []);
}
async function drag(cdp: CDPSession, from: Finger, to: Finger) {
  await touch(cdp, "touchStart", [from]);
  for (let step = 1; step <= 8; step++) await touch(cdp, "touchMove", [{ x: from.x + ((to.x - from.x) * step) / 8, y: from.y + ((to.y - from.y) * step) / 8 }]);
  await touch(cdp, "touchEnd", []);
}

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const center = async (target: Locator) => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("телефон: свайп листает соседние, сжатие пальцами при обычном масштабе — нет, «спрятать кнопки» не догоняет следующую работу @phone-only @phone", async ({ page }) => {
  const { newer, older } = await twoResults(page, "viewer-phone");
  await page.goto(`/r/${newer}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const cdp = await page.context().newCDPSession(page);
  const middle = await center(page.getByTestId("viewer-frame"));
  const close = page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true });

  // Касание, а сразу за ним свайп: отложенное «спрятать кнопки» не срабатывает уже на следующей работе.
  await touch(cdp, "touchStart", [middle]);
  await touch(cdp, "touchEnd", []);
  await drag(cdp, { x: middle.x + 110, y: middle.y }, { x: middle.x - 110, y: middle.y });
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));
  // Ждём дольше окна двойного касания (280 мс): проверяется именно отсутствие отложенного действия.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 450)));
  await expect(close).toBeVisible();

  await drag(cdp, { x: middle.x - 110, y: middle.y }, { x: middle.x + 110, y: middle.y });
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));

  // Два пальца сжали картинку (меньше обычной она не станет), один остался и ведёт вбок: это не свайп.
  const stage = page.getByTestId("viewer-stage");
  await touch(cdp, "touchStart", [{ x: middle.x - 100, y: middle.y }, { x: middle.x + 100, y: middle.y }]);
  await touch(cdp, "touchMove", [{ x: middle.x - 30, y: middle.y }, { x: middle.x + 30, y: middle.y }]);
  await touch(cdp, "touchMove", [{ x: middle.x + 30, y: middle.y }]);
  await touch(cdp, "touchMove", [{ x: middle.x - 150, y: middle.y }]);
  await touch(cdp, "touchEnd", []);
  await expect(stage).not.toHaveAttribute("data-zoomed");
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));

  // Листание без касаний — кнопками, для экранного диктора: на сенсорном экране они не видны.
  const next = page.getByRole("button", { name: "Следующий" });
  await expect(next).toBeEnabled();
  expect((await next.boundingBox())!.width).toBeLessThanOrEqual(1);
  await next.evaluate((button: HTMLButtonElement) => button.click());
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));
});

test("узкое окно с мышью: стрелки листания видны и листают, щелчок по картинке прячет кнопки", async ({ page }) => {
  const { newer, older } = await twoResults(page, "viewer-narrow-mouse");
  await page.setViewportSize({ width: 600, height: 800 });
  await page.goto(`/r/${newer}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const next = page.getByRole("button", { name: "Следующий" });
  expect((await next.boundingBox())!.width).toBeGreaterThanOrEqual(40);
  await expectReachable(page, next);
  await next.click();
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));
  await page.getByRole("button", { name: "Предыдущий" }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  await page.getByTestId("viewer-frame").click();
  await expect(page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true })).toBeHidden();
});

test("телефон: работа на весь экран, кнопки поверх неё 44 px, касание прячет их, «Подробнее» и «Ещё» — шторка @phone-only @phone", async ({ page }) => {
  const { newer } = await twoResults(page, "viewer-phone-actions");
  const viewer = page.getByTestId("viewer");
  // 320 — самый узкий телефон: нижний ряд с «Поделиться» не налезает и не вылезает за край.
  for (const size of [{ width: 390, height: 844 }, { width: 375, height: 667 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(size);
    await page.goto(`/r/${newer}`);
    await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
    await expectMainActionsReachable(page, viewer, PHONE_VIEWER_ACTIONS);
    await expectTouchTargets(viewer);
    for (const box of await viewer.locator(".viewer__bar--bottom button:visible, .viewer__bar--bottom a:visible").evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
    )) {
      expect(box.left, "кнопка нижнего ряда за левым краем").toBeGreaterThanOrEqual(0);
      expect(box.right, "кнопка нижнего ряда за правым краем").toBeLessThanOrEqual(size.width);
      expect(box.bottom, "кнопка нижнего ряда за нижним краем").toBeLessThanOrEqual(size.height);
    }
    // Квадратная картинка — во всю ширину экрана, а не в кусок над панелью.
    expect((await page.getByTestId("viewer-frame").boundingBox())!.width).toBeGreaterThanOrEqual(size.width - 1);
    expect(await noSideScroll(page)).toBe(true);
    await page.screenshot({ path: `test-results/viewer-phone-${size.width}x${size.height}.png` });
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/viewer-phone-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Касание по картинке прячет кнопки, следующее — возвращает.
  const close = viewer.getByRole("button", { name: "Закрыть", exact: true });
  const toolbar = viewer.getByRole("toolbar", { name: "Действия с работой" });
  const middle = await center(page.getByTestId("viewer-frame"));
  await page.touchscreen.tap(middle.x, middle.y);
  await expect(close).toBeHidden();
  await expect(toolbar).toBeHidden();
  await page.screenshot({ path: "test-results/viewer-phone-hidden.png" });
  await page.touchscreen.tap(middle.x, middle.y);
  await expect(close).toBeVisible();
  await expect(toolbar).toBeVisible();

  // «Подробнее»: промпт, параметры и все остальные действия. Касание мимо шторки закрывает её, просмотр остаётся.
  await viewer.getByRole("button", { name: "Подробнее" }).tap();
  const details = page.getByRole("dialog", { name: "Подробнее" });
  await expect(details.getByTestId("viewer-prompt")).toHaveText(NEWER);
  await expect(details.getByTestId("viewer-cost")).toContainText(/\d/);
  for (const name of ["Скопировать промпт", "Как референс", "Как первый кадр", "Как последний кадр", "Удалить"]) {
    await expect(details.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expectTouchTargets(details);
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: "test-results/viewer-phone-sheet.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/viewer-phone-sheet-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.touchscreen.tap(20, 20);
  await expect(details).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  // Системная «назад» закрывает шторку, а не уводит из просмотра.
  await viewer.getByRole("button", { name: "Подробнее" }).tap();
  await expect(details).toBeVisible();
  await page.goBack();
  await expect(details).toHaveCount(0);
  await expect(viewer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));

  // Фокус на кнопке, которая прячется, уходит на сам просмотр, а не теряется.
  await close.focus();
  await page.touchscreen.tap(middle.x, middle.y);
  await expect(close).toBeHidden();
  expect(await viewer.evaluate((root) => root === document.activeElement)).toBe(true);
  await page.touchscreen.tap(middle.x, middle.y);
  await expect(close).toBeVisible();

  // «Ещё» — та же шторка, действия сверху. Стрелки клавиатуры под шторкой не листают.
  await viewer.getByRole("button", { name: "Ещё" }).tap();
  const more = page.getByRole("dialog", { name: "Действия" });
  await expect(more).toBeVisible();
  await animationsSettled(page);
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  await expectReachable(page, more.getByRole("button", { name: "Удалить", exact: true }));

  // «Как референс»: шторка закрывается, работа уходит в референсы панели.
  await more.getByRole("button", { name: "Как референс", exact: true }).tap();
  await expect(more).toHaveCount(0);
  await expect(page.getByText("Добавлено в референсы")).toBeVisible();
  await close.tap();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByTestId("reference-thumb")).toHaveCount(1);

  // «Удалить»: шторка и просмотр закрываются, работы нет в ленте.
  await page.goto(`/r/${newer}`);
  await viewer.getByRole("button", { name: "Ещё" }).tap();
  await page.getByRole("dialog", { name: "Действия" }).getByRole("button", { name: "Удалить", exact: true }).tap();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Действия" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("card-ready")).toHaveCount(1);
});

/** Раскладка, которая не должна сдвигаться от увеличения: кнопки, окно, масштаб страницы, прокрутка вбок. */
const layoutOf = (page: Page) =>
  page.evaluate(() => ({
    buttons: Array.from(document.querySelectorAll(".viewer__bar .yk-button"), (button) => {
      const rect = button.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
    }),
    window: [window.innerWidth, window.innerHeight],
    pageScale: window.visualViewport?.scale ?? 1,
    sideScroll: document.documentElement.scrollWidth > window.innerWidth,
    scrollY: window.scrollY,
  }));

test("телефон: два пальца увеличивают только картинку — кнопки и окно на месте, свайп двигает её, а не листает @phone-only @phone", async ({ page }) => {
  const { newer } = await twoResults(page, "viewer-zoom");
  await page.goto(`/r/${newer}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const viewer = page.getByTestId("viewer");
  const stage = page.getByTestId("viewer-stage");
  const frame = page.getByTestId("viewer-frame");
  await viewer.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  const before = await layoutOf(page);
  expect(before.pageScale).toBe(1);
  expect(before.sideScroll).toBe(false);
  const plain = (await frame.boundingBox())!;
  const middle = await center(frame);
  const cdp = await page.context().newCDPSession(page);

  await pinch(cdp, middle, 60, 200);
  await expect(stage).toHaveAttribute("data-zoomed", "true");
  const zoomed = (await frame.boundingBox())!;
  expect(zoomed.width).toBeGreaterThan(plain.width * 2);
  expect(await layoutOf(page)).toEqual(before);
  await expectTouchTargets(viewer);
  await page.screenshot({ path: "test-results/viewer-phone-zoomed.png" });

  // Два пальца увеличили, один отпустили — оставшийся двигает картинку, а не листает.
  await touch(cdp, "touchStart", [{ x: middle.x - 20, y: middle.y }, { x: middle.x + 20, y: middle.y }]);
  await touch(cdp, "touchMove", [{ x: middle.x - 40, y: middle.y }, { x: middle.x + 40, y: middle.y }]);
  await touch(cdp, "touchMove", [{ x: middle.x - 40, y: middle.y }]);
  await expect(stage).toHaveAttribute("data-zoomed", "true");
  const pinched = (await frame.boundingBox())!;
  await touch(cdp, "touchMove", [{ x: middle.x - 40, y: middle.y + 120 }]);
  await touch(cdp, "touchEnd", []);
  await expect.poll(async () => (await frame.boundingBox())!.y).toBeGreaterThan(pinched.y + 50);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  const zoomedMore = (await frame.boundingBox())!;

  // Увеличенную картинку палец двигает: тот же жест при обычном масштабе открыл бы следующую работу.
  await drag(cdp, { x: middle.x + 100, y: middle.y }, { x: middle.x - 120, y: middle.y });
  await expect.poll(async () => (await frame.boundingBox())!.x).toBeLessThan(zoomedMore.x - 50);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  expect(await layoutOf(page)).toEqual(before);

  // Вертикальный свайп по увеличенной тоже двигает её: не закрывает просмотр и не открывает шторку.
  await drag(cdp, { x: middle.x, y: middle.y - 100 }, { x: middle.x, y: middle.y + 250 });
  await drag(cdp, { x: middle.x, y: middle.y + 100 }, { x: middle.x, y: middle.y - 250 });
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  await expect(stage).toHaveAttribute("data-zoomed", "true");
  await expect(page.getByRole("dialog", { name: "Подробнее" })).toHaveCount(0);

  // Двойное касание возвращает обычный масштаб; кадр ровно там, где был.
  for (let i = 0; i < 2; i++) {
    await touch(cdp, "touchStart", [middle]);
    await touch(cdp, "touchEnd", []);
  }
  await expect(stage).not.toHaveAttribute("data-zoomed");
  expect(await frame.boundingBox()).toEqual(plain);
  expect(await layoutOf(page)).toEqual(before);

  // Закрытие увеличенной: лента без масштаба страницы и без прокрутки вбок.
  await pinch(cdp, middle, 60, 200);
  await expect(stage).toHaveAttribute("data-zoomed", "true");
  await viewer.getByRole("button", { name: "Закрыть", exact: true }).tap();
  await expect(viewer).toHaveCount(0);
  expect(await page.evaluate(() => window.visualViewport?.scale ?? 1)).toBe(1);
  expect(await noSideScroll(page)).toBe(true);
});

/** Палец ведёт по шагам и задерживается в конце: отпускание без взмаха, решает только расстояние. */
async function dragAndHold(page: Page, cdp: CDPSession, from: Finger, to: Finger) {
  await touch(cdp, "touchStart", [from]);
  for (let step = 1; step <= 8; step++) await touch(cdp, "touchMove", [{ x: from.x + ((to.x - from.x) * step) / 8, y: from.y + ((to.y - from.y) * step) / 8 }]);
  // Палец стоит дольше окна, по которому меряется скорость (100 мс).
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 150)));
  await touch(cdp, "touchMove", [to]);
  await touch(cdp, "touchEnd", []);
}

/** Зазор между соседними работами при листании (PAGE_GAP_PX). */
const PAGE_GAP = 20;

/**
 * Ждёт первый кадр, где текущей стала работа с этим промптом, и говорит, что в нём было:
 * загружена ли уже её картинка и едет ли лента своей анимацией.
 */
const firstFrameOf = (page: Page, prompt: string) =>
  page.evaluate(
    (prompt) =>
      new Promise<{ loaded: boolean; gliding: boolean }>((resolve) => {
        const check = () => {
          const image = document.querySelector<HTMLImageElement>('[data-testid="viewer-image"]');
          if (image?.alt !== prompt) return requestAnimationFrame(check);
          const strip = document.querySelector<HTMLElement>(".viewer__strip")!;
          resolve({ loaded: image.complete && image.classList.contains("is-loaded"), gliding: strip.getAnimations().length > 0 });
        };
        check();
      }),
    prompt,
  );

test("телефон: листание как в «Фото» — соседняя выезжает за пальцем, слабый свайп пружинит, у края туго, новый свайп ловит ленту на лету @phone-only @phone", async ({ page }) => {
  const { newer, older } = await twoResults(page, "viewer-paging");
  await page.goto(`/r/${newer}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await animationsSettled(page);
  const frame = page.getByTestId("viewer-frame");
  const current = page.locator(".viewer__slide--current");
  const neighbor = page.locator(".viewer__slide--next");
  const plain = (await frame.boundingBox())!;
  const width = (await current.boundingBox())!.width;
  const middle = await center(frame);
  const cdp = await page.context().newCDPSession(page);

  // Середина свайпа влево: работа едет ровно за пальцем, следующая выезжает справа через зазор, уже загруженная.
  await expect(neighbor.locator(".viewer__img--full")).toHaveClass(/is-loaded/);
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 6; step++) await touch(cdp, "touchMove", [{ x: middle.x - step * 25, y: middle.y }]);
  expect((await frame.boundingBox())!.x).toBeCloseTo(plain.x - 150, 0);
  expect((await neighbor.boundingBox())!.x - (await current.boundingBox())!.x).toBeCloseTo(width + PAGE_GAP, 0);
  expect((await neighbor.boundingBox())!.x).toBeLessThan(width);
  await page.screenshot({ path: "test-results/swipe-paging-middle.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/swipe-paging-middle-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
  await touch(cdp, "touchCancel", []);
  await animationsSettled(page);
  expect(await frame.boundingBox()).toEqual(plain);

  // Слабый медленный свайп — пружинит назад, работа та же.
  await dragAndHold(page, cdp, middle, { x: middle.x - 60, y: middle.y });
  await animationsSettled(page);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  expect(await frame.boundingBox()).toEqual(plain);

  // Первая работа: вправо листать некуда — лента идёт туже пальца и возвращается.
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 8; step++) await touch(cdp, "touchMove", [{ x: middle.x + step * 25, y: middle.y }]);
  const resisted = (await frame.boundingBox())!.x - plain.x;
  expect(resisted).toBeGreaterThan(0);
  expect(resisted).toBeLessThan(200 / 2);
  await touch(cdp, "touchEnd", []);
  await animationsSettled(page);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  expect(await frame.boundingBox()).toEqual(plain);

  // Утянул далеко и отпустил: с первого же кадра следующая работа — текущая, с загруженной картинкой, и лента доезжает.
  const turned = firstFrameOf(page, OLDER);
  await dragAndHold(page, cdp, middle, { x: middle.x - 200, y: middle.y });
  expect(await turned).toEqual({ loaded: true, gliding: true });
  await expect(page).toHaveURL(new RegExp(`/r/${older}$`));

  // Сразу резкий взмах назад, пока лента ещё едет: он ловит её на лету и листает обратно.
  await page.evaluate(() => {
    const motion = document.querySelector<HTMLElement>(".viewer__strip")!.getAnimations()[0];
    (window as unknown as { caught: boolean }).caught = false;
    if (motion) motion.oncancel = () => ((window as unknown as { caught: boolean }).caught = true);
  });
  await drag(cdp, { x: middle.x - 100, y: middle.y }, { x: middle.x + 100, y: middle.y });
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  expect(await page.evaluate(() => (window as unknown as { caught: boolean }).caught)).toBe(true);
  await animationsSettled(page);
  expect(await frame.boundingBox()).toEqual(plain);

  // Без анимаций — простая смена: лента не едет.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const plainTurn = firstFrameOf(page, OLDER);
  await dragAndHold(page, cdp, middle, { x: middle.x - 200, y: middle.y });
  expect(await plainTurn).toEqual({ loaded: true, gliding: false });
  expect(await frame.boundingBox()).toEqual(plain);
});

test("телефон: свайп вниз — картинка за пальцем и влетает в карточку, слабый — пружинит назад, вверх — шторка @phone-only @phone", async ({ page }) => {
  const { newer } = await twoResults(page, "viewer-swipe");
  await page.getByTestId("card-ready").first().tap();
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await animationsSettled(page);
  const viewer = page.getByTestId("viewer");
  const frame = page.getByTestId("viewer-frame");
  const close = viewer.getByRole("button", { name: "Закрыть", exact: true });
  const plain = (await frame.boundingBox())!;
  const middle = await center(frame);
  const cdp = await page.context().newCDPSession(page);

  // Слабый свайп вниз: картинка возвращается на место, просмотр остаётся.
  await dragAndHold(page, cdp, middle, { x: middle.x, y: middle.y + 50 });
  await animationsSettled(page);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  expect(await frame.boundingBox()).toEqual(plain);
  await expect(close).toBeVisible();

  // Свайп вверх: шторка «Подробнее» идёт за пальцем, отпустили — встала на место.
  const details = page.getByRole("dialog", { name: "Подробнее" });
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 4; step++) await touch(cdp, "touchMove", [{ x: middle.x, y: middle.y - step * 40 }]);
  await expect(details).toBeVisible();
  const rising = (await details.boundingBox())!;
  for (let step = 5; step <= 8; step++) await touch(cdp, "touchMove", [{ x: middle.x, y: middle.y - step * 40 }]);
  await touch(cdp, "touchEnd", []);
  await animationsSettled(page);
  const opened = (await details.boundingBox())!;
  expect(opened.y).toBeLessThan(rising.y);
  await expect(details.getByTestId("viewer-prompt")).toHaveText(NEWER);
  expect(opened.y + opened.height).toBeCloseTo(page.viewportSize()!.height, 0);

  // Свайп вниз по шторке уводит её, просмотр остаётся.
  await drag(cdp, { x: middle.x, y: opened.y + 20 }, { x: middle.x, y: opened.y + 320 });
  await expect(details).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));

  // Свайп вниз: в середине картинка меньше и ниже, кнопки спрятаны, за ней видна лента.
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 6; step++) await touch(cdp, "touchMove", [{ x: middle.x + step * 4, y: middle.y + step * 35 }]);
  const pulled = (await frame.boundingBox())!;
  expect(pulled.width).toBeLessThan(plain.width);
  expect(pulled.y).toBeGreaterThan(plain.y);
  await expect(close).toBeHidden();
  await page.screenshot({ path: "test-results/swipe-down-middle.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/swipe-down-middle-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Отпустили — просмотр закрыт как кнопкой, картинка летит в свою карточку, и та на месте после полёта.
  await touch(cdp, "touchEnd", []);
  await expect(viewer).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  const card = page.locator(`[data-result-id="${newer}"] .card-media`);
  await expect(page.getByTestId("viewer-flight")).toHaveCount(0);
  await expect(card).toBeVisible();
  await expect(card).not.toHaveCSS("visibility", "hidden");

  // «Назад» возвращает в просмотр, как после закрытия кнопкой.
  await page.goBack();
  await expect(viewer).toBeVisible();

  // Без анимаций: тот же свайп просто закрывает — снимок только тает, не летит и не прячет карточку.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.evaluate(() => {
    const motions: string[] = [];
    (window as unknown as { shotMotions: string[] }).shotMotions = motions;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, keyframes, options) {
      if (this.classList.contains("viewer-flight__shot")) motions.push(JSON.stringify(keyframes));
      return animate.call(this, keyframes, options);
    };
  });
  await drag(cdp, middle, { x: middle.x, y: middle.y + 300 });
  await expect(viewer).toHaveCount(0);
  await expect(page.getByTestId("viewer-flight")).toHaveCount(0);
  const motions = await page.evaluate(() => (window as unknown as { shotMotions: string[] }).shotMotions);
  expect(motions).toHaveLength(1);
  expect(motions[0]).toContain("opacity");
  expect(motions[0]).not.toMatch(/transform|clipPath/);
});

test("телефон: свайп вниз сразу после слабого ведёт картинку, второй палец и сорванное касание возвращают её @phone-only @phone", async ({ page }) => {
  const { newer } = await twoResults(page, "viewer-swipe-again");
  await page.getByTestId("card-ready").first().tap();
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await animationsSettled(page);
  const stage = page.getByTestId("viewer-stage");
  const frame = page.getByTestId("viewer-frame");
  const plain = (await frame.boundingBox())!;
  const middle = await center(frame);
  const cdp = await page.context().newCDPSession(page);

  // Слабый свайп и сразу второй, пока первая картинка ещё пружинит: второй ведёт её с первого движения.
  await dragAndHold(page, cdp, middle, { x: middle.x, y: middle.y + 50 });
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 4; step++) await touch(cdp, "touchMove", [{ x: middle.x, y: middle.y + step * 40 }]);
  expect((await frame.boundingBox())!.y).toBeGreaterThan(plain.y + 100);

  // Второй палец посреди свайпа: картинка сразу на месте, и разведение пальцев её уже увеличивает.
  const fingers = (gap: number) => [{ x: middle.x - gap / 2, y: middle.y + 160 }, { x: middle.x + gap / 2, y: middle.y + 160 }];
  await touch(cdp, "touchStart", fingers(60));
  for (let step = 1; step <= 5; step++) await touch(cdp, "touchMove", fingers(60 + step * 30));
  expect((await frame.boundingBox())!.width).toBeGreaterThan(plain.width * 1.5);
  await touch(cdp, "touchEnd", []);
  await expect(stage).toHaveAttribute("data-zoomed", "true");
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  for (let i = 0; i < 2; i++) {
    await touch(cdp, "touchStart", [middle]);
    await touch(cdp, "touchEnd", []);
  }
  await expect(stage).not.toHaveAttribute("data-zoomed");
  await animationsSettled(page);

  // Касание сорвалось посреди свайпа (система забрала палец): картинка возвращается, просмотр открыт.
  await touch(cdp, "touchStart", [middle]);
  for (let step = 1; step <= 6; step++) await touch(cdp, "touchMove", [{ x: middle.x, y: middle.y + step * 40 }]);
  await touch(cdp, "touchCancel", []);
  await animationsSettled(page);
  expect(await frame.boundingBox()).toEqual(plain);
  await expect(page).toHaveURL(new RegExp(`/r/${newer}$`));
  await expect(page.getByTestId("viewer").getByRole("button", { name: "Закрыть", exact: true })).toBeVisible();
});

// Видео в просмотре (V6). Плеер, детали, кадры, скачивание mp4, листание вперемешку с картинкой.

const IMAGE_PROMPT = "Рыбацкая лодка у причала, акварель";
const VIDEO_PROMPT = "Волна накатывает на маяк";

/** Вход, картинка, потом видео с первым кадром: видео новее, картинка старше. */
async function imageThenVideo(page: Page, prefix: string): Promise<{ image: string; video: string }> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const launch = async (body: unknown) => {
    const response = await page.request.post("/api/generations", { data: body });
    expect(response.status(), await response.text()).toBe(201);
    return ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  };
  const image = await launch(launchBody({ prompt: IMAGE_PROMPT, count: 1 }));
  const png = await sharp({ create: { width: 1280, height: 720, channels: 3, background: "#3a6" } }).png().toBuffer();
  const uploaded = await page.request.post("/api/references", { multipart: { file: { name: "frame.png", mimeType: "image/png", buffer: png } } });
  expect(uploaded.status()).toBe(201);
  const first = { id: ((await uploaded.json()) as { id: string }).id, width: 1280, height: 720 };
  const video = await launch(videoLaunchBody({ prompt: VIDEO_PROMPT, firstFrameId: first.id }, { first }));
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 30_000 });
  return { image, video };
}

test("видео: плеер, детали, кадры, скачивание .mp4, листание вперемешку с картинкой", async ({ page }) => {
  const { image, video } = await imageThenVideo(page, "viewer-video");

  await page.getByTestId("card-ready").first().click();
  await expect(page).toHaveURL(new RegExp(`/r/${video}$`));
  const player = page.getByTestId("viewer-video");
  await expect(player).toBeVisible();
  await expect(player).toHaveAttribute("controls", "");
  await expect(player).toHaveAttribute("poster", /\/files\//);
  await expect(player).toHaveAttribute("src", /\/files\/u\/.+\/video\/.+\.mp4/);
  await expect(page.getByTestId("viewer-prompt")).toHaveText(VIDEO_PROMPT);

  // Детали (FR-018): модель, длительность, разрешение, звук, стоимость, кадры миниатюрами.
  const viewer = page.getByTestId("viewer");
  await expect(viewer).toContainText("MiniMax H3");
  await expect(viewer).toContainText("480p");
  await expect(page.getByTestId("viewer-duration")).toHaveText(/^\d+ с$/);
  await expect(page.getByTestId("viewer-sound")).toHaveText("Есть");
  await expect(page.getByTestId("viewer-cost")).toContainText(/\d/);
  await expect(page.getByTestId("viewer-frames").getByRole("img", { name: "Первый кадр" })).toBeVisible();

  await page.screenshot({ path: "test-results/viewer-video.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/viewer-video-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // Листание: картинка — следующая (старше), стрелка назад возвращает видео. У картинки — кадровые действия.
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(new RegExp(`/r/${image}$`));
  await expect(page.getByTestId("viewer-video")).toHaveCount(0);
  await expect(page.getByTestId("viewer-image")).toBeVisible();
  await expect(viewer.getByRole("button", { name: "Как первый кадр" })).toBeEnabled();
  await expect(viewer.getByRole("button", { name: "Как последний кадр" })).toBeEnabled();
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(new RegExp(`/r/${video}$`));
  await expect(page.getByTestId("viewer-video")).toBeVisible();
  await expect(viewer.getByRole("button", { name: "Как референс" })).toHaveCount(0);

  // Скачивание: настоящий mp4 с понятным именем.
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Скачать" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(new RegExp(`^inkocreator-\\d{4}-\\d{2}-\\d{2}-${video}\\.mp4$`));

  // «Повторить» возвращает в студию с видео-панелью: запрос, режим и первый кадр той генерации.
  await page.getByRole("button", { name: "Повторить" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByLabel("Промпт")).toHaveText(VIDEO_PROMPT);
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  // Кадр той генерации вернулся в панель вместе с размером.
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "filled");
});

test("видео: «Продолжить с последнего кадра» — панель в «Видео», последний кадр стал первым", async ({ page }) => {
  const { video } = await imageThenVideo(page, "viewer-continue");
  await page.goto(`/r/${video}`);
  await expect(page.getByTestId("viewer-video")).toBeVisible();
  await page.getByTestId("viewer-continue").click();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  const first = page.getByTestId("frame-slot-first");
  await expect(first).toHaveAttribute("data-state", "filled");
  await expect(first.locator("img")).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "empty");
  await page.screenshot({ path: "test-results/viewer-continue.png" });
});

test("картинка: «Как первый кадр» и «Как последний кадр» — панель в «Видео» с кадром", async ({ page }) => {
  const { image } = await imageThenVideo(page, "viewer-as-frame");
  await page.goto(`/r/${image}`);
  await page.getByRole("button", { name: "Как первый кадр" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "filled");

  await page.goto(`/r/${image}`);
  await page.getByRole("button", { name: "Как последний кадр" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "filled");
});

test("видео не проигралось: остаются постер и «Скачать»", async ({ page }) => {
  const { video } = await imageThenVideo(page, "viewer-video-error");
  await page.route(/\/files\/u\/[^?]+\/video\//, (route) =>
    route.fulfill({ status: 200, contentType: "video/mp4", body: "это не видео" }),
  );
  await page.goto(`/r/${video}`);
  const failed = page.getByTestId("viewer-video-failed");
  await expect(failed).toBeVisible();
  await expect(failed.getByRole("link", { name: "Скачать" })).toHaveAttribute("href", `/api/results/${video}/download`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
});

test("видео играет после открытия @webkit", async ({ page, browserName }) => {
  const { video } = await imageThenVideo(page, "viewer-video-play");
  await page.goto(`/r/${video}`);
  const player = page.getByTestId("viewer-video");
  await expect(player).toBeVisible();
  // Обычный Chromium из Playwright без H.264: играть его mp4 не может, это проверяет Safari (WebKit) и Chrome.
  const playable = await player.evaluate((el) => (el as HTMLVideoElement).canPlayType('video/mp4; codecs="avc1.42E01E"') !== "");
  test.skip(!playable, `${browserName}: нет декодера H.264, проигрывание проверяется в WebKit`);
  await player.evaluate((el) => (el as HTMLVideoElement).play().catch(() => undefined));
  await expect.poll(() => player.evaluate((el) => (el as HTMLVideoElement).currentTime), { timeout: 10_000 }).toBeGreaterThan(0);
});

test("телефон: видео между рядами кнопок — плеер не закрыт, касание по видео кнопки не прячет, «Продолжить» в «Ещё» @phone-only @phone", async ({ page }) => {
  const { image, video } = await imageThenVideo(page, "viewer-video-phone");
  await page.goto(`/r/${video}`);
  const player = page.getByTestId("viewer-video");
  await expect(player).toBeVisible();
  const viewer = page.getByTestId("viewer");
  const close = viewer.getByRole("button", { name: "Закрыть", exact: true });
  const toolbar = viewer.getByRole("toolbar", { name: "Действия с работой" });
  await viewer.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  const playerBox = (await player.boundingBox())!;
  const closeBox = (await close.boundingBox())!;
  expect(playerBox.y + playerBox.height, "низ плеера с его кнопками — над нижним рядом").toBeLessThanOrEqual((await toolbar.boundingBox())!.y);
  expect(playerBox.y, "верх плеера — под «Закрыть»").toBeGreaterThanOrEqual(closeBox.y + closeBox.height);
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: "test-results/viewer-video-phone.png" });

  // Касание по видео — его плееру: кнопки просмотра остаются.
  const middle = await center(player);
  await page.touchscreen.tap(middle.x, middle.y);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(close).toBeVisible();

  await viewer.getByRole("button", { name: "Ещё" }).tap();
  const more = page.getByRole("dialog", { name: "Действия" });
  await expect(more.getByTestId("viewer-continue")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toHaveCount(0);

  // Свайп по полосе кнопок плеера (ползунок) не листает, по остальному видео — листает.
  const cdp = await page.context().newCDPSession(page);
  const controlsY = playerBox.y + playerBox.height - 20;
  await drag(cdp, { x: middle.x + 110, y: controlsY }, { x: middle.x - 110, y: controlsY });
  await expect(page).toHaveURL(new RegExp(`/r/${video}$`));
  await drag(cdp, { x: middle.x + 110, y: middle.y }, { x: middle.x - 110, y: middle.y });
  await expect(page).toHaveURL(new RegExp(`/r/${image}$`));
});

test("прямая ссылка на медленной сети: пока карточка грузится, из просмотра уходят крестиком и Escape", async ({ page }) => {
  const { newer } = await twoResults(page, "viewer-loading");
  // Карточки нет ни в стартовом ответе, ни в ленте, а сама она не приходит — экран загрузки.
  await editStartData(page, (body) => ({ ...body, feed: { ...body.feed, items: body.feed.items.filter((item) => item.id !== newer) } }));
  await page.route("**/api/feed?**", () => undefined);
  await page.route(`**/api/results/${newer}`, () => undefined);
  for (const leave of [() => page.getByRole("button", { name: "Закрыть" }).click(), () => page.keyboard.press("Escape")]) {
    await page.goto(`/r/${newer}`);
    await expect(page.getByRole("dialog", { name: "Просмотр результата" })).toHaveAttribute("aria-busy", "true");
    await leave();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("dialog", { name: "Просмотр результата" })).toHaveCount(0);
  }
});
