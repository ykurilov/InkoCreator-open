import { expect, test, type Page } from "@playwright/test";

// Wan 2.6: аудио в референсы. Плитка с плеером и длиной, ссылка «@Audio_1» уходит в промпт,
// аудио — в referenceIds. Длинный файл отклоняется сразу понятными словами, набранный текст остаётся.

async function signIn(page: Page, name: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${name}-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
}

async function chooseWan(page: Page) {
  await page.getByRole("radio", { name: "Видео" }).click();
  await page.getByRole("button", { name: /^Модель:/ }).click();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Wan 2.6", { exact: true }).click();
}

test("голос к Wan 2.6: плитка «▶ 0:03» с плеером, «@Audio_1» и аудио уходят в запуск; длинный файл — отказ без потери текста", async ({ page }) => {
  await signIn(page, "audio-ref");
  const thumbs = page.getByTestId("reference-thumb");
  const prompt = page.getByLabel("Промпт");

  // В режиме «Изображение» аудио не берётся.
  await page.getByTestId("reference-input").setInputFiles("tests/fixtures/audio/voice-3s.m4a");
  await expect(page.getByText("Аудио — только в режиме «Видео»")).toBeVisible();
  await expect(thumbs).toHaveCount(0);

  await chooseWan(page);
  await prompt.fill("Девушка говорит этим голосом ");
  await page.getByTestId("reference-input").setInputFiles("tests/fixtures/audio/long-21s.mp3");
  await expect(page.getByText("long-21s.mp3: Аудио длиннее 20 секунд")).toBeVisible();
  await expect(thumbs).toHaveCount(0);
  await expect(prompt).toHaveText("Девушка говорит этим голосом ");

  await page.getByTestId("reference-input").setInputFiles("tests/fixtures/audio/voice-3s.m4a");
  await expect(thumbs).toHaveCount(1);
  await expect(thumbs).toHaveAttribute("data-kind", "audio");
  await expect(thumbs.getByTestId("audio-badge")).toHaveText("0:03");
  await expect(thumbs.getByTestId("not-sent")).toHaveCount(0);
  // Плеер берёт звук по своей ссылке.
  const audioUrl = await thumbs.locator("audio").getAttribute("src");
  const sound = await page.request.get(audioUrl!);
  expect(sound.headers()["content-type"]).toBe("audio/mpeg");

  await prompt.click();
  await page.keyboard.press("End");
  await page.getByTestId("mention-button").click();
  await page.getByTestId("mention-menu").getByRole("option", { name: /@Audio_1/ }).click();
  await expect(prompt.locator(".mention")).toHaveText(["@Audio_1"]);

  const launched = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/generations" && request.method() === "POST");
  await page.getByTestId("run-button").click();
  const body = (await launched).postDataJSON();
  expect(body).toMatchObject({ kind: "video", modelId: "wan-2.6", referenceIds: [expect.any(String)] });
  expect(body.prompt).toMatch(/^Девушка говорит этим голосом @Audio_1/);
});

test("телефон: плитка аудио — кнопка «Послушать» касанием, без наведения @phone @phone-only", async ({ page }) => {
  await signIn(page, "audio-ref-phone");
  await page.getByRole("radio", { name: "Видео" }).tap();
  await page.getByRole("button", { name: /^Модель:/ }).tap();
  await page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Все модели" }).getByText("Wan 2.6", { exact: true }).tap();
  await page.getByTestId("reference-input").setInputFiles("tests/fixtures/audio/tone-2s.wav");
  const play = page.getByTestId("reference-thumb").getByTestId("audio-play");
  await expect(play).toBeVisible();
  await play.tap();
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await play.tap();
  await expect(play).toHaveAttribute("aria-pressed", "false");
});
