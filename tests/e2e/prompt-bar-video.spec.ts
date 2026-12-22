import { expect, test, type Page } from "@playwright/test";

// V3: режим «Видео» в панели промпта. Переключение режимов ничего не теряет, цена видео меняется сразу,
// у каждой модели только её длительности, на телефоне параметры — в шторке настроек.
// Запуск и сквозной сценарий видео — срезы V4 и V8; здесь проверяется тело запроса, а не результат.

const START_BALANCE = 100_000;

async function runCost(page: Page): Promise<number> {
  const text = await page.getByTestId("run-button").locator(".run-button__cost").innerText();
  return Number(text.replace(/\D/g, ""));
}

async function signIn(page: Page, name: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${name}-${unique}@test.local`, balance: START_BALANCE } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
}

async function chooseModel(page: Page, name: string) {
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText(name, { exact: true }).click();
}

async function choose(page: Page, param: "Длительность" | "Разрешение", value: string) {
  await page.getByRole("button", { name: new RegExp(`^${param}:`) }).click();
  await page.getByRole("dialog", { name: param }).getByText(value, { exact: true }).click();
}

test("режим «Видео»: запрос и настройки режимов сохраняются, цена меняется сразу, у Veo только 4, 6, 8 с", async ({ page }) => {
  await signIn(page, "video-bar");
  const prompt = page.getByLabel("Промпт");
  const run = page.getByTestId("run-button");
  await prompt.fill("Лиса бежит по осеннему лесу");
  await expect(page.getByRole("radio", { name: "Изображение" })).toBeChecked();
  const imageCost = await runCost(page);

  // Видео: другая подсказка в поле, свои модели и параметры; запрос тот же.
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(prompt).toHaveText("Лиса бежит по осеннему лесу");
  await expect(prompt).toHaveAttribute("aria-placeholder", /движение, камеру и звук/);
  await expect(page.getByRole("button", { name: /^Модель: Seedance 2\.6/ })).toBeVisible();

  // MiniMax H3: 480p, 5 с → 10 с → 768p. Цена на кнопке пересчитывается при каждом выборе.
  await chooseModel(page, "MiniMax H3");
  await choose(page, "Разрешение", "480p");
  await choose(page, "Длительность", "5 с");
  const cost5s = await runCost(page);
  expect(cost5s).toBeGreaterThan(0);
  await choose(page, "Длительность", "10 с");
  await expect.poll(() => runCost(page)).toBeGreaterThanOrEqual(cost5s * 2 - 1);
  await expect.poll(() => runCost(page)).toBeLessThanOrEqual(cost5s * 2 + 1);
  await choose(page, "Разрешение", "768p");
  await expect.poll(() => runCost(page)).toBeGreaterThan(cost5s * 2);
  const cost768 = await runCost(page);
  // Звук у MiniMax есть всегда: переключателя нет. Вариантов 1.
  await expect(page.getByRole("button", { name: /^Звук:/ })).toHaveCount(0);
  await expect(page.getByTestId("variant-count")).toHaveText("1/4");
  await page.getByRole("button", { name: "Больше вариантов" }).click();
  await expect.poll(() => runCost(page)).toBe(cost768 * 2);
  await page.getByRole("button", { name: "Меньше вариантов" }).click();

  // Туда и обратно: у картинок свои настройки, у видео — свои.
  await page.getByRole("radio", { name: "Изображение" }).click();
  await expect(prompt).toHaveText("Лиса бежит по осеннему лесу");
  await expect(page.getByRole("button", { name: /^Модель: GPT Image 2.6 Sunburst/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Длительность:/ })).toHaveCount(0);
  expect(await runCost(page)).toBe(imageCost);
  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(page.getByRole("button", { name: /^Модель: MiniMax H3/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Длительность: 10 с/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Разрешение: 768p/ })).toBeVisible();
  await expect.poll(() => runCost(page)).toBe(cost768);

  // Veo: только свои длительности, переключатель звука, со звуком дороже.
  await chooseModel(page, "Veo 3.1 Fast");
  await page.getByRole("button", { name: /^Длительность:/ }).click();
  const durations = page.getByRole("dialog", { name: "Длительность" }).getByText(/^\d+ с$/);
  await expect(durations).toHaveText(["4 с", "6 с", "8 с"]);
  await page.keyboard.press("Escape");
  const withSound = await runCost(page);
  const sound = page.getByRole("button", { name: /^Звук:/ });
  await expect(sound).toHaveAttribute("aria-pressed", "true");
  await sound.click();
  await expect(sound).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => runCost(page)).toBeLessThan(withSound);
  await sound.click();
  await expect.poll(() => runCost(page)).toBe(withSound);

  // Тело запуска: ровно то, что показала панель. Что сервер делает с видео — generation-video.spec.ts.
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/generations", async (route) => {
    if (route.request().method() === "POST") requests.push(route.request().postDataJSON());
    await route.continue();
  });
  await run.click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toMatchObject({
    kind: "video",
    modelId: "veo-3.1-fast",
    prompt: "Лиса бежит по осеннему лесу",
    count: 1,
    sound: true,
    referenceIds: [],
    expectedPrice: withSound,
  });
});

test("видео: «Создать» без запроса неактивна и объяснена; режим и настройки переживают перезагрузку", async ({ page }) => {
  await signIn(page, "video-draft");
  await page.getByRole("radio", { name: "Видео" }).click();
  await chooseModel(page, "MiniMax H3");
  const run = page.getByTestId("run-button");
  await expect(run).toBeDisabled();
  await expect(run).toHaveAttribute("data-tip", "Опишите, что создать");
  await page.getByLabel("Промпт").fill("Волна");
  await expect(run).toBeEnabled();

  await page.reload();
  await expect(page.getByRole("radio", { name: "Видео" })).toBeChecked();
  await expect(page.getByRole("button", { name: /^Модель: MiniMax H3/ })).toBeVisible();
  await expect(page.getByLabel("Промпт")).toHaveText("Волна");
});

test("видео-референс с компьютера: плитка «▶ 0:03» уходит в referenceIds; в режиме «Изображение» видео не принимается", async ({ page }) => {
  await signIn(page, "video-ref-upload");
  const clip = "tests/fixtures/video/clip-640x360-16fps.mp4";
  const thumbs = page.getByTestId("reference-thumb");

  // Картинке видео не подходит: ошибка сразу, без отправки.
  await page.getByTestId("reference-input").setInputFiles(clip);
  await expect(page.getByText("Видео в референсы — только в режиме «Видео»")).toBeVisible();
  await expect(thumbs).toHaveCount(0);

  await page.getByRole("radio", { name: "Видео" }).click();
  await chooseModel(page, "Wan 2.6");
  await page.getByTestId("reference-input").setInputFiles(clip);
  await expect(thumbs).toHaveCount(1);
  await expect(thumbs.getByTestId("video-badge")).toHaveText("0:03");
  await expect(thumbs.getByTestId("not-sent")).toHaveCount(0);

  await page.getByLabel("Промпт").fill("Тот же танец, но на крыше");
  const launched = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/generations" && request.method() === "POST");
  await page.getByTestId("run-button").click();
  const body = (await launched).postDataJSON();
  expect(body).toMatchObject({ kind: "video", modelId: "wan-2.6", referenceIds: [expect.any(String)] });
  await expect(page.getByTestId("card-pending")).toHaveCount(1);
});

test("ролик для правки ставит пропорции как у себя (вертикальный — 9:16); человек меняет их, запуск — с его выбором", async ({ page }) => {
  await signIn(page, "video-ref-aspect");
  await page.getByRole("radio", { name: "Видео" }).click();
  await chooseModel(page, "Wan 2.6");
  const aspect = page.getByRole("button", { name: /^Пропорции:/ });
  await expect(aspect).toHaveAccessibleName(/16:9/);
  await page.getByTestId("reference-input").setInputFiles("tests/fixtures/video/portrait-360x640.mp4");
  await expect(page.getByTestId("reference-thumb")).toHaveCount(1);
  await expect(aspect).toHaveAccessibleName(/9:16/);

  await aspect.click();
  await page.getByRole("dialog", { name: "Пропорции" }).getByText("1:1", { exact: true }).click();
  await expect(aspect).toHaveAccessibleName(/1:1/);
  await page.getByLabel("Промпт").fill("Тот же кадр, но ночью");
  const launched = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/generations" && request.method() === "POST");
  await page.getByTestId("run-button").click();
  expect((await launched).postDataJSON()).toMatchObject({ kind: "video", modelId: "wan-2.6", aspect: "1:1", referenceIds: [expect.any(String)] });
});

test("телефон: параметры видео — в шторке настроек @phone @phone-only", async ({ page }) => {
  await signIn(page, "video-phone");
  await page.getByLabel("Промпт").fill("Кошка идёт по крыше");
  await page.getByRole("radio", { name: "Видео" }).tap();
  await expect(page.getByTestId("prompt-bar")).toHaveAttribute("data-mode", "video");
  await page.getByRole("button", { name: /^Модель:/ }).tap();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Veo 3.1 Fast", { exact: true }).tap();
  const before = await runCost(page);

  await page.getByTestId("settings-button").tap();
  const sheet = page.getByRole("dialog", { name: "Настройки" });
  for (const group of ["Длительность", "Разрешение", "Пропорции", "Звук"]) {
    await expect(sheet.getByRole("region", { name: group })).toBeVisible();
  }
  await sheet.getByRole("button", { name: /^Длительность:/ }).tap();
  await sheet.getByRole("group", { name: "Длительность" }).getByRole("button", { name: /^8 с/ }).tap();
  await expect(sheet.getByRole("button", { name: "Длительность: 8 с" })).toBeVisible();
  await sheet.getByRole("button", { name: /^Звук:/ }).tap();
  await sheet.getByRole("group", { name: "Звук" }).getByRole("button", { name: /^Без звука/ }).tap();
  await expect(sheet.getByRole("button", { name: "Звук: Без звука" })).toBeVisible();
  await sheet.getByRole("button", { name: "Больше вариантов" }).tap();
  await expect(sheet.getByTestId("variant-count")).toHaveText("2/4");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  expect(await runCost(page)).not.toBe(before);
});
