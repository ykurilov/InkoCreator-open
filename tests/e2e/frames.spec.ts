import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { launchBody, videoLaunchBody } from "../helpers/generations";

// V5 и specs/003 (панель «вариант 1»): кадры «начало → конец» и референсы — плитки в один ряд над полем, поле от двух
// строк. Кадр файлом и его удаление; у MiniMax кадр с референсами — референсы помечены «не уйдёт», рядом счётчик и
// розовый блок с причиной, цена та же, запуск уходит без них; кадр меньше, чем нужно модели, — ошибка сразу.
// «Последний кадр видео» как источник — тесты references.*.

const picture = (size: number | [number, number], color = "#3a7") => {
  const [width, height] = typeof size === "number" ? [size, size] : size;
  return sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer()
    .then((buffer) => ({ name: `frame-${width}x${height}.png`, mimeType: "image/png", buffer }));
};

async function signIn(page: Page, name: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${name}-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
  // На компьютере режим — двумя кнопками, на телефоне — одной, которая переключает.
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(page.getByTestId("prompt-bar")).toHaveAttribute("data-mode", "video");
}

async function chooseModel(page: Page, name: string) {
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText(name, { exact: true }).click();
}

/** Снимки в светлой и тёмной теме; тёмный — когда смена цветов уже дошла до конца. */
async function snapshot(page: Page, name: string) {
  await page.screenshot({ path: `test-results/${name}.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: `test-results/${name}-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
}

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

test("ряд вложений: кадры «начало → конец» и референсы над полем в две строки; первый кадр файлом, убрать крестиком", async ({ page }) => {
  await signIn(page, "frame-file");
  const strip = page.getByTestId("reference-strip");
  await expect(strip).toContainText("Кадры");
  await expect(strip.getByRole("group", { name: "Референсы" })).toBeVisible();
  await expect(strip).not.toContainText("Референсы");
  // Переключатель режима — в том же верхнем ряду, первым, до вложений.
  const mode = page.getByTestId("mode-switch");
  await expect(mode.getByRole("radio", { name: "Видео" })).toBeChecked();
  const modeBox = (await mode.boundingBox())!;
  expect(modeBox.x + modeBox.width).toBeLessThanOrEqual((await strip.boundingBox())!.x);
  const first = page.getByTestId("frame-slot-first");
  const last = page.getByTestId("frame-slot-last");
  await expect(first).toHaveAttribute("data-state", "empty");
  await expect(first).toHaveAccessibleName("Добавить первый кадр");
  await expect(last).toHaveAccessibleName("Добавить последний кадр");
  await expect(strip.getByRole("button", { name: "Добавить референс" })).toBeVisible();

  // Поле начинается с двух строк и растёт до 160 px.
  const prompt = page.getByLabel("Промпт");
  expect(await prompt.evaluate((el) => el.clientHeight >= 2 * parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
  await prompt.fill(Array.from({ length: 20 }, (_, i) => `Строка ${i + 1}`).join("\n"));
  await expect.poll(() => prompt.evaluate((el) => Math.round(el.getBoundingClientRect().height))).toBe(160);
  await prompt.fill("");

  await page.getByTestId("frame-input-first").setInputFiles(await picture([640, 360]));
  await expect(first).toHaveAttribute("data-state", "filled");
  await expect(first.getByRole("img", { name: "Первый кадр" })).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("reference-upload")).toHaveCount(0);

  // С первым кадром запрос можно не писать: «Создать» доступна.
  await expect(page.getByTestId("run-button")).toBeEnabled();
  await snapshot(page, "frames-first");

  await first.hover();
  await first.getByRole("button", { name: "Убрать первый кадр" }).click();
  await expect(first).toHaveAttribute("data-state", "empty");
  // Без кадра запрос снова обязателен.
  await expect(page.getByTestId("run-button")).toBeDisabled();

  // Кадры не смешиваются с режимом «Изображение»: там мест кадров нет.
  await page.getByRole("radio", { name: "Изображение" }).click();
  await expect(page.getByTestId("frame-slots")).toHaveCount(0);
});

test("MiniMax: кадр и референсы — референсы «не уйдёт», цена та же, запуск без референсов", async ({ page }) => {
  await signIn(page, "frame-minimax");
  await chooseModel(page, "MiniMax H3");
  const tray = page.getByTestId("reference-thumb");

  await page.getByTestId("frame-input-first").setInputFiles(await picture([640, 360]));
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "filled");
  const withFrame = await runCost(page);

  await page.getByTestId("reference-input").setInputFiles([await picture(512, "#c33"), await picture(512, "#33c")]);
  await expect(tray).toHaveCount(2);
  // У MiniMax кадры с референсами не сочетаются: референсы помечены, кадр главнее, цена не изменилась.
  await expect(tray.getByTestId("not-sent")).toHaveCount(2);
  await expect(tray.first().getByTestId("not-sent")).toHaveAttribute("data-tip", /MiniMax H3 не сочетает кадры и референсы/);
  await expect(page.getByTestId("frame-slot-first").getByTestId("not-sent")).toHaveCount(0);
  expect(await runCost(page)).toBe(withFrame);
  // Сколько не уйдёт — в ряду, почему — розовым блоком под ним.
  await expect(page.getByTestId("not-sent-count")).toHaveText("2 не уйдут");
  await expect(page.getByTestId("video-plan-note")).toHaveText(
    "Помеченное не уйдёт. MiniMax H3 не сочетает кадры и референсы: уйдут только кадры.",
  );
  await snapshot(page, "frames-minimax");

  // Запуск уходит с первым кадром и без референсов; запрос не нужен.
  const launched = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/generations" && request.method() === "POST");
  await page.getByTestId("run-button").click();
  const body = (await launched).postDataJSON();
  expect(body).toMatchObject({ kind: "video", modelId: "minimax-h3", referenceIds: [], expectedPrice: withFrame });
  expect(body.firstFrameId).toEqual(expect.any(String));
  expect(body.lastFrameId).toBeUndefined();
  await expect(page.getByTestId("card-pending")).toHaveCount(1);

  // Кадр убрали — референсы снова обычные.
  await page.getByTestId("frame-slot-first").hover();
  await page.getByRole("button", { name: "Убрать первый кадр" }).click();
  await expect(tray.getByTestId("not-sent")).toHaveCount(0);
  await expect(page.getByTestId("not-sent-count")).toHaveCount(0);
  await expect(page.getByTestId("video-plan-note")).toHaveCount(0);
});

test("последний кадр без первого не уйдёт; Kling 3.0 Pro: слишком маленький кадр — ошибка сразу", async ({ page }) => {
  await signIn(page, "frame-kling");
  await chooseModel(page, "Kling 3.0 Pro");
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "empty");

  // 200×200 меньше, чем нужно модели (300 px): ошибка при добавлении, кадра в панели нет.
  await page.getByTestId("frame-input-first").setInputFiles(await picture(200));
  await expect(page.getByText(/Кадр слишком маленький для Kling 3\.0 Pro/)).toBeVisible();
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "empty");

  // Слишком вытянутый — тоже сразу.
  await page.getByTestId("frame-input-first").setInputFiles(await picture([1600, 400]));
  await expect(page.getByText(/Кадр слишком вытянутый для Kling 3\.0 Pro/)).toBeVisible();
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "empty");

  // Подходящий последний кадр без первого принимается, но помечен: без первого он не уйдёт.
  await page.getByTestId("frame-input-last").setInputFiles(await picture(512));
  const last = page.getByTestId("frame-slot-last");
  await expect(last).toHaveAttribute("data-state", "filled");
  await expect(last.getByTestId("not-sent")).toHaveAttribute("data-tip", /Последний кадр нужен вместе с первым/);

  await page.getByTestId("frame-input-first").setInputFiles(await picture(512, "#c80"));
  await expect(page.getByTestId("frame-slot-first")).toHaveAttribute("data-state", "filled");
  await expect(last.getByTestId("not-sent")).toHaveCount(0);
});

test("телефон: места кадров в панели видны и помечают «не уйдёт» @phone-only @phone", async ({ page }) => {
  await signIn(page, "frame-phone");
  await chooseModel(page, "MiniMax H3");
  await page.getByTestId("frame-input-first").setInputFiles(await picture([640, 360]));
  await page.getByTestId("reference-input").setInputFiles(await picture(512, "#c33"));
  await expect(page.getByTestId("not-sent")).toHaveCount(1);
  await expect(page.getByTestId("frame-slot-first")).toBeInViewport();
  // На телефоне счётчика в ряду нет, причина — розовым блоком; режим — слева в верхнем ряду.
  await expect(page.getByTestId("not-sent-count")).toBeHidden();
  await expect(page.getByTestId("video-plan-note")).toBeInViewport();
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  await expect(page.getByTestId("mode-switch")).toBeInViewport();
  await expect(page.getByTestId("run-button")).toBeInViewport();
  await snapshot(page, "frames-phone");

  // Горизонтальной прокрутки страницы нет.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("пустой кадр → «Из моих работ»: только картинки, одна на выбор, проверка модели, картинка встаёт в кадр @phone", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `frame-works-${unique}@test.local`, balance: 1_000_000 } });
  for (const data of [launchBody({ count: 2, prompt: "груша" }), videoLaunchBody({ count: 1, prompt: "волна" })]) {
    expect((await page.request.post("/api/generations", { data })).status()).toBe(201);
  }
  await expect
    .poll(async () => ((await (await page.request.get("/api/feed/counts")).json()) as { all: number }).all, { timeout: 60_000 })
    .toBe(3);
  await page.goto("/");
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(page.getByTestId("prompt-bar")).toHaveAttribute("data-mode", "video");

  const first = page.getByTestId("frame-slot-first");
  const openWorks = async () => {
    await first.click();
    const menu = page.getByRole("menu", { name: "Добавить первый кадр" });
    await expect(menu.getByRole("menuitem", { name: /С компьютера.*Картинка$/ })).toBeVisible();
    await expect(menu).toBeInViewport();
    await menu.getByRole("menuitem", { name: /Из моих работ/ }).click();
    const picker = page.getByRole("dialog", { name: "Мои работы" });
    await expect(picker).toBeVisible();
    return picker;
  };

  // Escape закрывает меню, фокус — снова на плитке кадра.
  await first.click();
  await expect(page.getByRole("menu", { name: "Добавить первый кадр" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // В окне только картинки, вкладки «Видео» нет; отметить можно одну — новая отметка заменяет прежнюю.
  let picker = await openWorks();
  await expect(picker.getByText("Выберите картинку — встанет в первый кадр")).toBeVisible();
  await expect(picker.getByRole("tab", { name: /^Видео/ })).toHaveCount(0);
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(2);
  await expect(picker.getByTestId("video-badge")).toHaveCount(0);
  await cells.nth(0).click();
  await cells.nth(1).click();
  await expect(cells.nth(0)).toHaveAttribute("aria-pressed", "false");
  await expect(cells.nth(1)).toHaveAttribute("aria-pressed", "true");

  // Картинки подделки мелкие (128 px): модель по умолчанию их не берёт. Причина — в окне, окно открыто, кадр пуст.
  await picker.getByRole("button", { name: "Поставить в кадр" }).click();
  await expect(picker.getByTestId("works-hint")).toHaveText(/Кадр слишком маленький для/);
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: "Отмена" }).click();
  await expect(first).toHaveAttribute("data-state", "empty");

  // Veo 3.1 Fast мелкие кадры принимает: выбранная картинка встаёт в первый кадр.
  await chooseModel(page, "Veo 3.1 Fast");
  picker = await openWorks();
  await cells.first().click();
  await page.screenshot({ path: `test-results/frame-works-picker-${test.info().project.name}.png` });
  await picker.getByRole("button", { name: "Поставить в кадр" }).click();
  await expect(picker).toHaveCount(0);
  await expect(first).toHaveAttribute("data-state", "filled");
  await expect(first.getByRole("img", { name: "Первый кадр" })).toHaveJSProperty("complete", true);
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "empty");
  await expect(page.getByTestId("reference-thumb")).toHaveCount(0);

  // «С компьютера» у кадра — выбор файла, файл встаёт в последний кадр.
  await page.getByTestId("frame-slot-last").click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menu", { name: "Добавить последний кадр" }).getByRole("menuitem", { name: /С компьютера/ }).click();
  await (await chooser).setFiles(await picture(512));
  await expect(page.getByTestId("frame-slot-last")).toHaveAttribute("data-state", "filled");
});

test("пустой кадр → «Из загруженных»: прошлая картинка встаёт в кадр без новой загрузки, проверка модели — в окне", async ({ page }) => {
  await signIn(page, "frame-uploaded");
  await chooseModel(page, "Kling 3.0 Pro");
  // Две прошлые загрузки: 200 px мал для Kling, 512 px подходит. Новые — первыми.
  for (const size of [200, 512]) {
    const response = await page.request.post("/api/references", { multipart: { file: await picture(size) } });
    expect(response.status()).toBe(201);
  }
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/references")) uploads.push(request.url());
  });

  const first = page.getByTestId("frame-slot-first");
  await first.click();
  await page.getByRole("menu", { name: "Добавить первый кадр" }).getByRole("menuitem", { name: /Из загруженных/ }).click();
  const picker = page.getByRole("dialog", { name: "Загруженные" });
  await expect(picker.getByText("Выберите картинку — встанет в первый кадр")).toBeVisible();
  await expect(picker.getByTestId("works-cell")).toHaveCount(2);

  // Мелкая не подходит модели: причина в окне, окно открыто, кадр пуст. Новая отметка заменяет прежнюю.
  const small = picker.getByRole("button", { name: "Картинка 200×200" });
  const fit = picker.getByRole("button", { name: "Картинка 512×512" });
  await small.click();
  await picker.getByRole("button", { name: "Поставить в кадр" }).click();
  await expect(picker.getByTestId("works-hint")).toHaveText(/Кадр слишком маленький для Kling 3\.0 Pro/);
  await expect(first).toHaveAttribute("data-state", "empty");
  await fit.click();
  await expect(small).toHaveAttribute("aria-pressed", "false");
  await picker.getByRole("button", { name: "Поставить в кадр" }).click();
  await expect(picker).toHaveCount(0);
  await expect(first).toHaveAttribute("data-state", "filled");
  await expect(page.getByTestId("reference-thumb")).toHaveCount(0);
  expect(uploads).toEqual([]);
});

test("«Из загруженных» для кадра: сбой — причина и «Повторить», за страницей одних видео догружаются фото", async ({ page }) => {
  await signIn(page, "frame-uploaded-pages");
  const response = await page.request.post("/api/references", { multipart: { file: await picture(512) } });
  expect(response.status()).toBe(201);
  // Первая просьба списка обрывается; две страницы — одни видео (в окне кадра их не видно), фото — на третьей.
  const cursors = ["00000000-0000-7000-8000-0000000000fe", "00000000-0000-7000-8000-0000000000ff"];
  const video = (n: number) => ({
    id: `00000000-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`,
    kind: "video",
    thumbUrl: null,
    width: 1280,
    height: 720,
    durationMs: 4000,
    bytes: 1000,
    source: "upload",
    createdAt: new Date().toISOString(),
    characterSheet: false,
  });
  let asked = 0;
  await page.route(/\/api\/references(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    asked += 1;
    if (asked === 1) return route.fulfill({ status: 500, json: { error: "internal", message: "сбой" } });
    const url = route.request().url();
    if (!url.includes("cursor=")) return route.fulfill({ json: { items: [1, 2, 3].map(video), nextCursor: cursors[0] } });
    if (url.includes(cursors[0]!)) return route.fulfill({ json: { items: [4, 5, 6].map(video), nextCursor: cursors[1] } });
    return route.continue({ url: url.replace(`?cursor=${cursors[1]}`, "") });
  });

  await page.getByTestId("frame-slot-first").click();
  await page.getByRole("menu", { name: "Добавить первый кадр" }).getByRole("menuitem", { name: /Из загруженных/ }).click();
  const picker = page.getByRole("dialog", { name: "Загруженные" });
  await expect(picker.getByTestId("works-failed")).toBeVisible();
  await expect(picker.getByText("Здесь пока ничего нет")).toHaveCount(0);
  await picker.getByRole("button", { name: "Повторить" }).click();
  await expect(picker.getByRole("button", { name: "Картинка 512×512" })).toBeVisible();
  await expect(picker.getByTestId("works-cell")).toHaveCount(1);
  await expect(picker.getByText("Здесь пока ничего нет")).toHaveCount(0);
});
