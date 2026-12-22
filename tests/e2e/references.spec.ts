import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { launchBody, videoLaunchBody } from "../helpers/generations";

// US2 на подделке провайдера: «+» с несколькими файлами, «убрать», плохой файл — ошибка сразу, лимит Grok
// до запуска, «Как референс» из ленты, запуск с референсами. Форматы, размеры и порядок — тесты references.*.

const fixture = (name: string) => readFileSync(new URL(`../fixtures/images/${name}.webp`, import.meta.url));
const webp = (name: string, index = 0) => ({ name: `${name}-${index}.webp`, mimeType: "image/webp", buffer: fixture(name) });
/** Разные файлы: одинаковый файл второй раз — тот же референс, панель его не повторит. */
const distinctPng = async (index: number) => ({
  name: `color-${index}.png`,
  mimeType: "image/png",
  buffer: await sharp({ create: { width: 200, height: 200, channels: 3, background: `#${(0x203040 + index * 0x101010).toString(16)}` } }).png().toBuffer(),
});

async function chooseModel(page: Page, name: string) {
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText(name, { exact: true }).click();
}

test("референсы: файлы, лимит модели, результат из ленты и запуск", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `refs-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  const prompt = page.getByLabel("Промпт");
  const run = page.getByTestId("run-button");
  const input = page.getByTestId("reference-input");
  const thumbs = page.getByTestId("reference-thumb");
  const limit = page.getByTestId("reference-limit");

  // Готовый результат в ленте — его потом возьмём как референс.
  await chooseModel(page, "GPT Image 2.5 Flare");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  await prompt.fill("Груша на подоконнике");
  await run.click();
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  // Два файла сразу — две миниатюры; одну убрали.
  await input.setInputFiles([webp("apple"), webp("pear")]);
  await expect(thumbs).toHaveCount(2);
  await expect(page.getByTestId("reference-upload")).toHaveCount(0);
  await thumbs.first().hover();
  await thumbs.first().getByRole("button", { name: "Убрать референс" }).click();
  await expect(thumbs).toHaveCount(1);

  // GIF — ошибка сразу, без отправки.
  await input.setInputFiles({ name: "cat.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
  await expect(page.getByText(/cat\.gif: Такой формат не подходит/)).toBeVisible();
  await expect(thumbs).toHaveCount(1);

  // Картинка меньше 128 px — понятная причина сразу, на сервер не уходит.
  const tiny = await sharp({ create: { width: 100, height: 300, channels: 3, background: "#c33" } }).png().toBuffer();
  await input.setInputFiles({ name: "tiny.png", mimeType: "image/png", buffer: tiny });
  await expect(page.getByText(/tiny\.png: Картинка слишком маленькая.*100 px.*128 px/)).toBeVisible();
  await expect(thumbs).toHaveCount(1);

  // Шесть референсов у Nano Banana — «не больше 5» до запуска, «Создать» недоступна.
  await input.setInputFiles(await Promise.all([1, 2, 3, 4, 5].map(distinctPng)));
  await expect(thumbs).toHaveCount(6);
  await chooseModel(page, "Nano Banana");
  await expect(limit).toContainText("не больше 5");
  await expect(run).toBeDisabled();
  await thumbs.last().hover();
  await thumbs.last().getByRole("button", { name: "Убрать референс" }).click();
  await expect(limit).toHaveCount(0);
  await expect(run).toBeEnabled();

  // «Как референс» из ленты — шестой референс; у Flare лимит 16.
  await chooseModel(page, "GPT Image 2.5 Flare");
  await page.getByTestId("card-ready").first().hover();
  await page.getByRole("button", { name: "Как референс" }).first().click();
  await expect(thumbs).toHaveCount(6);
  await expect(limit).toHaveCount(0);

  // Запуск с референсами: сервер принял все шесть в том же порядке, картинка пришла.
  await prompt.fill("Натюрморт по референсам");
  const launched = page.waitForResponse((r) => r.url().endsWith("/api/generations") && r.request().method() === "POST");
  await run.click();
  const response = await launched;
  expect(response.status()).toBe(201);
  const sent = JSON.parse(response.request().postData()!).referenceIds as string[];
  expect(sent).toHaveLength(6);
  const { generation } = await response.json();
  await expect(page.getByTestId("card-ready")).toHaveCount(2, { timeout: 15_000 });
  const details = await (await page.request.get(`/api/generations/${generation.id}`)).json();
  expect(details.references.map((r: { id: string }) => r.id)).toEqual(sent);
  expect(details.references.at(-1).source).toBe("result");

  await page.screenshot({ path: "test-results/references-studio.png" });
});

test("загрузку референса можно отменить: крестик виден без наведения, «Создать» свободна, ошибки нет", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `refs-cancel-${unique}@test.local`, balance: 100_000 } });
  // Сервер не отвечает: загрузка висит, пока её не отменят.
  await page.route("**/api/references", (route) => (route.request().method() === "POST" ? undefined : route.continue()));
  await page.goto("/");
  await page.getByLabel("Промпт").fill("Груша");
  await page.getByTestId("reference-input").setInputFiles(webp("pear"));
  const upload = page.getByTestId("reference-upload");
  await expect(upload).toHaveCount(1);
  await expect(page.getByTestId("run-button")).toBeDisabled();
  const cancel = upload.getByRole("button", { name: "Отменить загрузку: pear-0.webp" });
  await expect(cancel).toHaveCSS("opacity", "1");
  await cancel.click();
  await expect(upload).toHaveCount(0);
  await expect(page.getByTestId("reference-thumb")).toHaveCount(0);
  await expect(page.getByTestId("run-button")).toBeEnabled();
  await expect(page.getByText(/pear-0\.webp:/)).toHaveCount(0);
});

test("место для загрузок кончилось: понятная причина и что сделать, референс не добавлен @phone", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // Предел по умолчанию — 1 ГБ; он уже занят прежними загрузками.
  await page.request.post("/api/test/login", { data: { email: `refs-full-${unique}@test.local`, balance: 100_000, uploadedBytes: 1024 ** 3 } });
  await page.goto("/");
  await page.getByTestId("reference-input").setInputFiles(webp("pear"));
  await expect(page.getByText(/pear-0\.webp: Место для ваших загрузок закончилось: занято 1 ГБ из 1 ГБ\. Возьмите референс «Из загруженных» или «Из моих работ»/)).toBeVisible();
  await expect(page.getByTestId("reference-upload")).toHaveCount(0);
  await expect(page.getByTestId("reference-thumb")).toHaveCount(0);
  await page.screenshot({ path: `test-results/references-uploads-full-${test.info().project.name}.png` });
});

/** Вход и готовые работы в ленте: две картинки и одно видео. */
async function signInWithWorks(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `works-${unique}@test.local`, balance: 1_000_000 } });
  for (const data of [launchBody({ count: 2, prompt: "груша" }), videoLaunchBody({ count: 1, prompt: "волна" })]) {
    expect((await page.request.post("/api/generations", { data })).status()).toBe(201);
  }
  await expect
    .poll(async () => ((await (await page.request.get("/api/feed/counts")).json()) as { all: number }).all, { timeout: 60_000 })
    .toBe(3);
  await page.goto("/");
}

test("«+» → «Из моих работ»: вкладки со счётчиками, номера по порядку, лимит модели, видео — только в режиме «Видео»", async ({ page }) => {
  await signInWithWorks(page);
  const thumbs = page.getByTestId("reference-thumb");
  const openWorks = async () => {
    await page.getByRole("button", { name: "Добавить референс" }).click();
    const menu = page.getByRole("menu", { name: "Добавить референс" });
    await expect(menu.getByRole("menuitem", { name: /С компьютера/ })).toBeVisible();
    await menu.getByRole("menuitem", { name: /Из моих работ.*То, что уже создано здесь/ }).click();
    const picker = page.getByRole("dialog", { name: "Мои работы" });
    await expect(picker).toBeVisible();
    return picker;
  };

  // Изображение: в меню «С компьютера — картинка», видео в окне отметить нельзя, окно объясняет почему.
  await page.getByRole("button", { name: "Добавить референс" }).click();
  await expect(page.getByRole("menuitem", { name: /С компьютера.*Картинка$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  let picker = await openWorks();
  await expect(picker.getByRole("tab", { name: "Всё 3" })).toHaveAttribute("aria-selected", "true");
  await expect(picker.getByRole("tab", { name: "Картинки 2" })).toBeVisible();
  await expect(picker.getByRole("tab", { name: "Видео 1" })).toBeVisible();
  await expect(picker.getByTestId("works-note")).toHaveText("Видео в референсы — только в режиме «Видео»");
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(3);
  const videoCell = cells.filter({ has: page.getByTestId("video-badge") });
  // Недоступная работа помечена aria-disabled: Playwright её не нажимает, человек — может, и видит причину.
  await expect(videoCell).toHaveAttribute("aria-disabled", "true");
  await videoCell.click({ force: true });
  await expect(videoCell).toHaveAttribute("aria-pressed", "false");
  await expect(picker.getByTestId("works-hint")).toHaveText("Видео в референсы — только в режиме «Видео»");

  await picker.getByRole("tab", { name: "Картинки 2" }).click();
  await expect(cells).toHaveCount(2);
  await cells.first().click();
  await expect(cells.first().getByTestId("works-number")).toHaveText("1");
  await expect(picker.getByText("Выбрано 1")).toBeVisible();
  await picker.getByRole("button", { name: "Добавить 1" }).click();
  await expect(picker).toHaveCount(0);
  await expect(thumbs).toHaveCount(1);

  // Видео, Gemini Omni Flash 1.2: картинки и ролики, номера — порядок выбора.
  await page.getByRole("radio", { name: "Видео" }).click();
  await chooseModel(page, "Gemini Omni Flash 1.2");
  await expect(thumbs).toHaveCount(0);
  picker = await openWorks();
  await expect(picker.getByTestId("works-note")).toHaveCount(0);
  const images = cells.filter({ hasNot: page.getByTestId("video-badge") });
  await images.nth(0).click();
  await expect(images.nth(0).getByTestId("works-number")).toHaveText("1");
  await cells.filter({ has: page.getByTestId("video-badge") }).click();
  await expect(cells.filter({ has: page.getByTestId("video-badge") }).getByTestId("works-number")).toHaveText("2");
  await page.screenshot({ path: "test-results/works-picker.png" });
  // Вторая работа не встала: окно не закрывается, в выборе остаётся только она.
  let fromResult = 0;
  await page.route("**/api/references/from-result", (route) =>
    ++fromResult === 2
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "Сервер споткнулся" }) })
      : route.continue(),
  );
  await picker.getByRole("button", { name: "Добавить 2" }).click();
  await expect(picker.getByTestId("works-hint")).toHaveText("Сервер споткнулся");
  await expect(thumbs).toHaveCount(1);
  await expect(images.nth(0)).toHaveAttribute("aria-pressed", "false");
  await expect(cells.filter({ has: page.getByTestId("video-badge") }).getByTestId("works-number")).toHaveText("1");
  await picker.getByRole("button", { name: "Добавить 1" }).click();
  await expect(picker).toHaveCount(0);
  await expect(thumbs).toHaveCount(2);
  await expect(thumbs.nth(0).getByTestId("video-badge")).toHaveCount(0);
  await expect(thumbs.nth(1).getByTestId("video-badge")).toBeVisible();

  // Места кончились (у FLUX.1 Kontext Pro лимит 1 картинка, одна уже в трее): окно так и говорит, «Отмена» ничего не добавляет.
  await page.getByRole("radio", { name: "Изображение" }).click();
  await chooseModel(page, "FLUX.1 Kontext Pro");
  await expect(thumbs).toHaveCount(1);
  picker = await openWorks();
  await expect(picker.getByText("Референсов уже столько, сколько берёт модель")).toBeVisible();
  await picker.getByRole("button", { name: "Отмена" }).click();
  await expect(picker).toHaveCount(0);
  await expect(thumbs).toHaveCount(1);
});

test("телефон: «назад», пока работа встаёт в панель, окно не закрывает, ошибка видна в окне @phone-only @phone", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `works-back-${unique}@test.local`, balance: 100_000 } });
  expect((await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "груша" }) })).status()).toBe(201);
  await expect
    .poll(async () => ((await (await page.request.get("/api/feed/counts")).json()) as { all: number }).all, { timeout: 30_000 })
    .toBe(1);
  await page.goto("/");
  await page.getByRole("button", { name: "Добавить референс" }).click();
  await page.getByRole("menu", { name: "Добавить референс" }).getByRole("menuitem", { name: /Из моих работ/ }).click();
  const picker = page.getByRole("dialog", { name: "Мои работы" });
  await expect(picker).toBeVisible();
  await picker.getByTestId("works-cell").first().tap();

  let answer!: () => Promise<void>;
  const asked = new Promise<void>((resolve) => {
    void page.route("**/api/references/from-result", (route) => {
      answer = () => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "Сервер споткнулся" }) });
      resolve();
    });
  });
  await picker.getByRole("button", { name: "Добавить 1" }).tap();
  await asked;
  await page.goBack();
  await expect(picker).toBeVisible();
  await answer();
  await expect(picker.getByTestId("works-hint")).toHaveText("Сервер споткнулся");
  // Добавление кончилось: «назад» снова закрывает окно и оставляет на странице.
  await page.goBack();
  await expect(picker).toHaveCount(0);
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
});

test("«+» → «Из загруженных»: прошлый файл снова в референсах без новой загрузки", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `uploaded-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  const thumbs = page.getByTestId("reference-thumb");

  // Загрузили два файла и убрали их из панели: на сервере они остались.
  await page.getByTestId("reference-input").setInputFiles([webp("apple"), webp("pear")]);
  await expect(thumbs).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    await thumbs.first().hover();
    await thumbs.first().getByRole("button", { name: "Убрать референс" }).click();
  }
  await expect(thumbs).toHaveCount(0);

  const uploads: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/references")) uploads.push(request.url());
  });
  const openUploaded = async () => {
    await page.getByRole("button", { name: "Добавить референс" }).click();
    await page.getByRole("menu", { name: "Добавить референс" }).getByRole("menuitem", { name: /Из загруженных/ }).click();
    const picker = page.getByRole("dialog", { name: "Загруженные" });
    await expect(picker).toBeVisible();
    return picker;
  };

  let picker = await openUploaded();
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(2);
  await expect(picker.getByText("Сегодня")).toBeVisible();
  await cells.first().click();
  await expect(cells.first().getByTestId("works-number")).toHaveText("1");
  await picker.getByRole("button", { name: "Добавить 1" }).click();
  await expect(picker).toHaveCount(0);
  await expect(thumbs).toHaveCount(1);

  // То, что уже в панели, второй раз не отмечается: окно объясняет почему.
  picker = await openUploaded();
  await expect(cells.first()).toHaveAttribute("aria-disabled", "true");
  await cells.first().click({ force: true });
  await expect(picker.getByTestId("works-hint")).toHaveText("Уже в референсах");
  await picker.getByRole("button", { name: "Отмена" }).click();
  expect(uploads).toEqual([]);
});

/** Вход и три своих загрузки; первая — референс готовой генерации. */
async function signInWithUploads(page: Page, label: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${label}-${unique}@test.local`, balance: 100_000 } });
  const ids: string[] = [];
  for (const index of [1, 2, 3]) {
    const response = await page.request.post("/api/references", { multipart: { file: await distinctPng(index) } });
    expect(response.status()).toBe(201);
    ids.push(((await response.json()) as { id: string }).id);
  }
  const launched = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "С референсом", referenceIds: [ids[0]!] }) });
  expect(launched.status()).toBe(201);
  const resultId = ((await launched.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return { ids, resultId };
}

async function openUploadedPicker(page: Page) {
  await page.getByRole("button", { name: "Добавить референс" }).click();
  await page.getByRole("menu", { name: "Добавить референс" }).getByRole("menuitem", { name: /Из загруженных/ }).click();
  const picker = page.getByRole("dialog", { name: "Загруженные" });
  await expect(picker).toBeVisible();
  return picker;
}

test("«Из загруженных» → «Убрать лишние»: отметил, подтвердил — пропало из списка, в старой генерации видно", async ({ page }) => {
  const { resultId } = await signInWithUploads(page, "uploaded-remove");
  let picker = await openUploadedPicker(page);
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(3);

  // Выбор и уборка не смешиваются: отмеченное для панели сбрасывается при входе в уборку.
  await cells.nth(0).click();
  await expect(picker.getByRole("button", { name: "Добавить 1" })).toBeVisible();
  await picker.getByRole("button", { name: "Убрать лишние" }).click();
  await expect(picker.getByText(/пропадёт только из этого списка/)).toBeVisible();
  await expect(cells.nth(0)).toHaveAttribute("aria-pressed", "false");

  // Отметили два самых старых (первая загрузка — референс генерации), подтвердили.
  await cells.nth(1).click();
  await cells.nth(2).click();
  await expect(picker.getByText("Отмечено 2")).toBeVisible();
  await picker.getByRole("button", { name: "Удалить 2" }).click();
  await expect(picker.getByText("Удалить 2 из загруженных? В прошлых генерациях они останутся")).toBeVisible();
  await picker.getByRole("button", { name: "Да, удалить" }).click();
  await expect(cells).toHaveCount(1);
  const done = picker.getByTestId("uploaded-removed");
  await expect(done).toContainText("Удалено из загруженных: 2");
  // Окно снова в обычном выборе.
  await expect(picker.getByRole("button", { name: "Убрать лишние" })).toBeVisible();
  await page.screenshot({ path: "test-results/uploaded-removed.png" });

  // «Вернуть» прямо в окне — и снова убрали.
  await done.getByRole("button", { name: "Вернуть" }).click();
  await expect(cells).toHaveCount(3);
  await expect(done).toHaveCount(0);
  await picker.getByRole("button", { name: "Убрать лишние" }).click();
  await cells.nth(1).click();
  await cells.nth(2).click();
  await picker.getByRole("button", { name: "Удалить 2" }).click();
  await picker.getByRole("button", { name: "Да, удалить" }).click();
  await expect(cells).toHaveCount(1);
  await picker.getByRole("button", { name: "Отмена" }).click();

  // Сервер помнит: при новом открытии убранного нет.
  picker = await openUploadedPicker(page);
  await expect(cells).toHaveCount(1);
  await picker.getByRole("button", { name: "Отмена" }).click();

  // Старая генерация по-прежнему показывает свой референс.
  await page.goto(`/r/${resultId}`);
  const refs = page.getByTestId("viewer-references").getByRole("img", { name: "Референс" });
  await expect(refs).toHaveCount(1);
  await expect.poll(() => refs.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
});

test("«Загруженные»: две уборки подряд копятся в одном «Вернуть»; потерянный ответ возврата не оставляет баннер", async ({ page }) => {
  await signInWithUploads(page, "uploaded-remove-twice");
  const picker = await openUploadedPicker(page);
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(3);
  for (const left of [2, 1]) {
    await picker.getByRole("button", { name: "Убрать лишние" }).click();
    await cells.nth(0).click();
    await picker.getByRole("button", { name: "Удалить 1" }).click();
    await picker.getByRole("button", { name: "Да, удалить" }).click();
    await expect(cells).toHaveCount(left);
  }
  const done = picker.getByTestId("uploaded-removed");
  await expect(done).toContainText("Удалено из загруженных: 2");

  // Сервер вернул, а ответ до экрана не дошёл.
  await page.route("**/api/references/restore", async (route) => {
    await route.fetch();
    await route.abort("connectionreset");
  });
  await done.getByRole("button", { name: "Вернуть" }).click();
  await expect(cells).toHaveCount(3);
  await expect(done).toHaveCount(0);
});

test("«Загруженные»: «Вернуть» недоступна, пока идёт возврат; сбой возвращённой уборки не ложится на новую", async ({ page }) => {
  await signInWithUploads(page, "uploaded-remove-undo-race");
  const picker = await openUploadedPicker(page);
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(3);
  const removeFirst = async () => {
    await picker.getByRole("button", { name: "Убрать лишние" }).click();
    await cells.nth(0).click();
    await picker.getByRole("button", { name: "Удалить 1" }).click();
    await picker.getByRole("button", { name: "Да, удалить" }).click();
  };

  // Первая уборка прервалась.
  await page.route("**/api/references/remove", (route) => route.abort("connectionreset"), { times: 1 });
  await removeFirst();
  const done = picker.getByTestId("uploaded-removed");
  await expect(done).toContainText("Удаление прервалось");

  // Возврат завис: второй раз «Вернуть» не нажать, а новая уборка тем временем проходит.
  let releaseRestore!: () => void;
  const restoreHeld = new Promise<void>((resolve) => (releaseRestore = resolve));
  await page.route("**/api/references/restore", async (route) => {
    await restoreHeld;
    await route.continue();
  });
  await done.getByRole("button", { name: "Вернуть" }).click();
  await expect(done.getByRole("button", { name: "Вернуть" })).toBeDisabled();
  await expect(cells).toHaveCount(3);
  await removeFirst();
  await expect(cells).toHaveCount(2);
  releaseRestore();

  // В баннере осталась только новая, удачная уборка.
  await expect(done).toHaveText(/Удалено из загруженных: 1/);
  await expect(done.getByRole("button", { name: "Вернуть" })).toBeEnabled();
});

test("телефон: уборка «Загруженных» касаниями, кнопки внизу видны и не меньше 44 px @phone-only @phone", async ({ page }) => {
  await signInWithUploads(page, "uploaded-remove-phone");
  const picker = await openUploadedPicker(page);
  const cells = picker.getByTestId("works-cell");
  await expect(cells).toHaveCount(3);
  const start = picker.getByRole("button", { name: "Убрать лишние" });
  expect((await start.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await start.tap();
  await cells.nth(2).tap();
  const remove = picker.getByRole("button", { name: "Удалить 1" });
  await expect(remove).toBeInViewport();
  expect((await remove.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await remove.tap();
  const confirm = picker.getByRole("button", { name: "Да, удалить" });
  await expect(confirm).toBeInViewport();
  expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: "test-results/uploaded-remove-phone.png" });
  await confirm.tap();
  await expect(cells).toHaveCount(2);
});

/** Картинка нужного размера прямо в браузере: перетаскивание файла с компьютера в окно. */
async function dropFile(page: Page, target: string, file: { name: string; type: string; size?: number }) {
  const dataTransfer = await page.evaluateHandle(async ({ name, type, size }) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size ?? 256;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#c33";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const blob = type.startsWith("image/")
      ? await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), type))
      : new Blob(["не картинка"], { type });
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], name, { type }));
    return transfer;
  }, file);
  await page.dispatchEvent(target, "dragenter", { dataTransfer });
  await page.dispatchEvent(target, "dragover", { dataTransfer });
  await page.dispatchEvent(target, "drop", { dataTransfer });
}

test("перетаскивание фото мышью в панель промпта: прикрепляется по правилам «+», мимо панели — не уводит со студии", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `drop-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  const bar = page.getByTestId("prompt-bar");
  const thumbs = page.getByTestId("reference-thumb");

  // Пока файл над панелью — она подсвечена; бросили — референс в ряду.
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "x.png", { type: "image/png" }));
    return transfer;
  });
  await page.dispatchEvent("[data-testid=prompt-bar]", "dragenter", { dataTransfer });
  await expect(bar).toHaveAttribute("data-drop", "true");
  await page.screenshot({ path: "test-results/drop-hover.png" });
  await page.dispatchEvent("[data-testid=prompt-bar]", "dragleave", { dataTransfer });
  await expect(bar).not.toHaveAttribute("data-drop", "true");

  await dropFile(page, "#prompt-input", { name: "red.png", type: "image/png" });
  await expect(thumbs).toHaveCount(1, { timeout: 15_000 });

  // Те же правила, что у «+»: меньше 128 px и не тот формат — ошибка сразу, без вложения.
  await dropFile(page, "[data-testid=prompt-bar]", { name: "tiny.png", type: "image/png", size: 64 });
  await expect(page.getByText(/tiny\.png:/)).toBeVisible();
  await dropFile(page, "[data-testid=prompt-bar]", { name: "notes.txt", type: "text/plain" });
  await expect(page.getByText(/notes\.txt:/)).toBeVisible();
  await expect(thumbs).toHaveCount(1);

  // Мимо панели: браузер не открывает файл вместо студии.
  const prevented = await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "stray.png", { type: "image/png" }));
    const over = new DragEvent("dragover", { dataTransfer: transfer, bubbles: true, cancelable: true });
    const drop = new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true });
    const feed = document.querySelector("[aria-label='Результаты']")!;
    feed.dispatchEvent(over);
    feed.dispatchEvent(drop);
    return { over: over.defaultPrevented, drop: drop.defaultPrevented };
  });
  expect(prevented).toEqual({ over: true, drop: true });
  await expect(thumbs).toHaveCount(1);
  await expect(page).toHaveURL(/\/$/);
});

test("картинку вставили из буфера (Ctrl+V) в поле промпта — она в референсах, текст поля не трогается", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `paste-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  const input = page.getByLabel("Промпт");
  await input.fill("Кот в шляпе");
  const pasted = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    canvas.getContext("2d")!.fillRect(0, 0, 256, 256);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "image.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
    document.querySelector("#prompt-input")!.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(pasted).toBe(true);
  await expect(page.getByTestId("reference-thumb")).toHaveCount(1, { timeout: 15_000 });
  await expect(input).toHaveText("Кот в шляпе");
});

test("картинку из ленты перетащили мышью в панель промпта — она в референсах", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `drag-card-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  await page.getByLabel("Промпт").fill("Слива на блюдце");
  await page.getByTestId("run-button").click();
  const card = page.getByTestId("card-ready").first();
  await expect(card).toBeVisible({ timeout: 15_000 });

  await card.dragTo(page.getByTestId("prompt-bar"));
  await expect(page.getByTestId("reference-thumb")).toHaveCount(1, { timeout: 15_000 });
  // Студия на месте: бросок не открыл картинку.
  await expect(page).toHaveURL(/\/$/);
});
