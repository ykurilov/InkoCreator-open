import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { animationsSettled, expectReachable } from "../helpers/viewer";

// Выделения в «Редакторе» (specs/018-image-lightroom, этап 7): части интерфейса работают вместе — пустое состояние,
// «+ Добавить», ручки градиента и кисть прямо на картинке, «Добавить/Вычесть», «Обратить», заливка, ожидание и ошибка
// нейросети с «Повторить», «Сохранить» отправляет выделения. Телефон — чип выделения над полосой, кисть одним
// пальцем, два пальца приближают. Ответы нейросети подменены: тест не платит и не зависит от её скорости.

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Горы и небо" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

async function catchSave(page: Page, source: string) {
  const sent: Record<string, unknown>[] = [];
  const result = await (await page.request.get(`/api/results/${source}`)).json();
  await page.route("**/api/image-edits", async (route: Route) => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ result }) });
  });
  return sent;
}

const SKY_ID = "00000000-0000-4000-8000-0000000000a1";

/** Локальное выделение неба подменено: верхняя треть; первые failSkyTimes запросов — сбой. */
async function fakeAreas(page: Page, { failSkyTimes }: { failSkyTimes: number }) {
  const skyUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#000";
    g.fillRect(0, 0, 256, 256);
    g.fillStyle = "#fff";
    g.fillRect(0, 0, 256, 90);
    return canvas.toDataURL("image/png");
  });
  const calls: string[] = [];
  let failuresLeft = failSkyTimes;
  await page.route("**/api/image-masks", async (route: Route) => {
    const { area } = route.request().postDataJSON() as { area: "sky" };
    calls.push(area);
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      return route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "mask_failed", message: "x" }) });
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ mask: { id: SKY_ID, area: "sky", status: "ready", share: 0.3, url: skyUrl, width: 256, height: 256 } }),
    });
  });
  return calls;
}

async function shoot(page: Page, name: string) {
  // Панель — с начала: на снимке видно список и действия выбранного.
  await page.evaluate(() => document.querySelectorAll(".editor__body, .lr-sheet__body").forEach((element) => element.scrollTo(0, 0)));
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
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

const center = async (target: Locator) => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};

async function mouseDrag(page: Page, from: { x: number; y: number }, dx: number, dy: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + (dx * i) / 8, from.y + (dy * i) / 8);
  await page.mouse.up();
}

type SentMask = { id: string; invert?: boolean; local: Record<string, number>; parts: { op: string; kind: string; maskId?: string; strokes?: unknown[]; center?: { x: number } }[] };

test("компьютер: пусто → градиент с ручками, кисть, небо после сбоя, вычесть, обратить — «Сохранить» отправляет выделения", async ({ page }) => {
  const source = await readyImage(page, "masks");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const sent = await catchSave(page, source);
  const calls = await fakeAreas(page, { failSkyTimes: 2 });

  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await editor.getByTestId("editor-tool-masks").click();

  // Пусто: что это и с чего начать. Небо (бесплатное) ищется сразу.
  await expect(editor.getByTestId("masks-empty")).toBeVisible();
  await expect.poll(() => calls).toContain("sky");
  await expect(editor.getByTestId("masks-start-sky")).toBeVisible();
  await expect(editor.getByTestId("masks-start-subject")).toHaveCount(0);
  await expect(editor.getByTestId("masks-start-skin")).toHaveCount(0);
  await expect(editor.getByTestId("masks-start-face")).toHaveCount(0);
  await shoot(page, "desktop-empty");

  // Круглый градиент: появляется сразу, ручки на картинке; центр тянется мышью.
  await editor.getByTestId("masks-start-radial").click();
  await expect(editor.getByTestId("mask-row-m1")).toHaveAttribute("aria-pressed", "true");
  const centerHandle = editor.getByTestId("mask-handle-center");
  await expect(centerHandle).toBeVisible();
  const before = await center(centerHandle);
  await mouseDrag(page, before, -60, 0);
  await expect.poll(async () => (await center(centerHandle)).x).toBeLessThan(before.x - 40);
  await editor.getByTestId("mask-slider-exposure").fill("80");
  await expect(editor.getByTestId("editor-tool-masks").locator(".editor__dot")).toBeVisible();
  await expect(editor.getByTestId("mask-row-m1").locator("img")).toBeVisible();
  await shoot(page, "desktop-radial");

  // Вычесть линейный градиент: у выделения две части, вторая — «−».
  await editor.getByTestId("mask-subtract-part").click();
  await editor.getByTestId("mask-subtract-part-menu-linear").click();
  await expect(editor.getByTestId("mask-part-1")).toContainText("−");
  await expect(editor.getByTestId("mask-handle-from")).toBeVisible();

  // «Обратить» и показ заливкой.
  await editor.getByTestId("mask-invert").click();
  await expect(editor.getByTestId("mask-invert")).toHaveAttribute("aria-pressed", "true");
  await editor.getByTestId("mask-eye").click();
  await expect(editor.getByTestId("mask-eye")).toHaveAttribute("aria-pressed", "false");
  await editor.getByTestId("mask-eye").click();

  // Кисть: подсказка, штрих мышью по фото.
  await editor.getByTestId("masks-add").click();
  await editor.getByTestId("masks-add-menu-brush").click();
  await expect(editor.getByTestId("mask-row-m2")).toHaveAttribute("aria-pressed", "true");
  await expect(editor.getByTestId("mask-brush")).toContainText("Проведите по фото");
  const shot = await center(editor.getByTestId("editor-shot"));
  await mouseDrag(page, { x: shot.x - 80, y: shot.y + 40 }, 160, 0);
  await expect(editor.getByTestId("mask-brush")).toContainText("Проведите ещё");
  await editor.getByTestId("mask-slider-saturation").fill("-40");
  await shoot(page, "desktop-brush");

  // Небо: сбой — понятная строка и «Повторить»; ползунок двигается и пока ждём; повтор — готово.
  await editor.getByTestId("masks-add").click();
  await editor.getByTestId("masks-add-menu-sky").click();
  await expect(editor.getByTestId("mask-status")).toContainText("Не получилось выделить");
  await editor.getByTestId("mask-slider-shadows").fill("30");
  await shoot(page, "desktop-sky-error");
  await editor.getByTestId("mask-retry").click();
  await expect(editor.getByTestId("mask-status")).toContainText("Ищу небо");
  await expect(editor.getByTestId("mask-status")).toBeHidden();
  await expect(editor.getByTestId("mask-slider-shadows")).toHaveValue("30");
  await expect(editor.getByTestId("mask-row-m3").locator("img")).toBeVisible();

  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  expect(sent).toHaveLength(1);
  const masks = (sent[0]!.recipe as { masks: SentMask[] }).masks;
  expect(masks.map((mask) => mask.id)).toEqual(["m1", "m2", "m3"]);
  expect(masks[0]).toMatchObject({ invert: true, local: { exposure: 80 } });
  expect(masks[0]!.parts.map((part) => `${part.op}:${part.kind}`)).toEqual(["add:radial", "subtract:linear"]);
  expect(masks[0]!.parts[0]!.center!.x).toBeLessThan(0.5);
  expect(masks[1]!.parts[0]!.strokes).toHaveLength(1);
  expect(masks[2]).toMatchObject({ local: { shadows: 30 }, parts: [{ kind: "ai", area: "sky", maskId: SKY_ID }] });
});

test("телефон: группа «Выделения», чип над полосой, кисть пальцем, два пальца приближают, «Сохранить» видно @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "masks-phone");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const sent = await catchSave(page, source);
  await fakeAreas(page, { failSkyTimes: 0 });
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Редактировать" }).click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await animationsSettled(page);

  await editor.getByTestId("editor-group-masks").tap();
  await expect(editor.getByTestId("sheet-masks").getByTestId("masks-empty")).toBeVisible();
  await shoot(page, "phone-empty");

  // Небо: пока ищется — уже чип; готово — миниатюра.
  await editor.getByTestId("masks-start-sky").tap();
  const skyChip = editor.getByTestId("mask-chip-m1");
  await expect(skyChip).toHaveAttribute("aria-selected", "true");
  await expect(skyChip.locator("img")).toBeVisible();
  await editor.getByTestId("mask-slider-exposure").fill("-60");

  // Кисть: штрих одним пальцем.
  await editor.getByTestId("masks-add").tap();
  await editor.getByTestId("masks-add-menu-brush").tap();
  const brushChip = editor.getByTestId("mask-chip-m2");
  await expect(brushChip).toHaveAttribute("aria-selected", "true");
  const cdp = await page.context().newCDPSession(page);
  const shot = await center(editor.getByTestId("editor-shot"));
  const finger = (i: number) => [{ x: shot.x - 60 + i * 20, y: shot.y, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: finger(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: finger(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(brushChip.locator("img")).toBeVisible();
  await editor.getByTestId("mask-slider-clarity").fill("50");

  // Два пальца — фото приближается, штриха не добавляется.
  const pinch = (spread: number) => [
    { x: shot.x - spread, y: shot.y, id: 1 },
    { x: shot.x + spread, y: shot.y, id: 2 },
  ];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pinch(30) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pinch(30 + i * 15) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(editor.getByTestId("editor-shot")).toHaveAttribute("style", /scale\((?!1\))/);

  // Всё, что нажимают, — не меньше 44 px; «Сохранить» видно и нажимается.
  const save = editor.getByTestId("editor-save");
  const targets = [skyChip, brushChip, editor.getByTestId("masks-add"), editor.getByTestId("mask-add-part"), editor.getByTestId("mask-invert"), editor.getByTestId("mask-eye"), editor.getByTestId("brush-erase")];
  for (const group of ["looks", "light", "color", "detail", "effects", "masks", "crop"]) targets.push(editor.getByTestId(`editor-group-${group}`));
  for (const target of targets) expect((await target.boundingBox())!.height, "цель касания не меньше 44 px").toBeGreaterThanOrEqual(44);
  await expectReachable(page, save);
  await shoot(page, "phone-brush");

  await save.tap();
  await expect(editor).toBeHidden();
  const masks = (sent[0]!.recipe as { masks: SentMask[] }).masks;
  expect(masks[0]).toMatchObject({ local: { exposure: -60 }, parts: [{ kind: "ai", area: "sky", maskId: SKY_ID }] });
  expect(masks[1]!.parts[0]!.strokes).toHaveLength(1);
});

test("компьютер: Escape при открытом меню видов закрывает только меню — редактор и просмотр на месте", async ({ page }) => {
  const source = await readyImage(page, "masks-esc");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await fakeAreas(page, { failSkyTimes: 0 });
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await editor.getByTestId("editor-tool-masks").click();
  await editor.getByTestId("masks-start-radial").click();
  await editor.getByTestId("masks-add").click();
  const menu = page.getByTestId("masks-add-menu");
  await expect(menu).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId("mask-row-m1")).toBeVisible();
  await expect(page.getByTestId("viewer")).toBeVisible();
});

test("телефон: «Назад» при открытом меню видов закрывает только меню — выделение на месте; следующее «Назад» закрывает редактор @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "masks-back");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await fakeAreas(page, { failSkyTimes: 0 });
  const back = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => setTimeout(resolve, 100), { once: true });
          history.back();
        }),
    );
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Редактировать" }).click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await animationsSettled(page);
  await editor.getByTestId("editor-group-masks").tap();
  await editor.getByTestId("masks-start-radial").tap();
  const chip = editor.getByTestId("mask-chip-m1");
  await expect(chip).toHaveAttribute("aria-selected", "true");
  await editor.getByTestId("masks-add").tap();
  const menu = page.getByTestId("masks-add-menu");
  await expect(menu).toBeVisible();

  await back();
  await expect(menu).toBeHidden();
  await expect(editor).toBeVisible();
  await expect(chip).toBeVisible();

  // Пустое выделение без ползунков — не правка (сохранять нечего): «Назад» закрывает редактор без вопроса.
  await back();
  await expect(editor).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
});
