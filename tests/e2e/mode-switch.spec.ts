import { expect, test, type Page } from "@playwright/test";

// Режим «картинка | видео»: значки слева вверху панели, до «+»; вкладки ленты по виду ставят панель в свой режим,
// пустая вкладка предлагает сразу создать такую работу.

async function signIn(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `mode-switch-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
}

async function shootBar(page: Page, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
  const bar = page.getByTestId("prompt-bar");
  await bar.screenshot({ path: `test-results/${name}-light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await bar.screenshot({ path: `test-results/${name}-dark.png` });
  await page.emulateMedia({ colorScheme: "light" });
}

test("телефон: вкладка «Видео» ставит панель в видео, «Создать видео» в пустой ленте, значки режима @phone-only @phone", async ({ page }) => {
  await signIn(page);
  const bar = page.getByTestId("prompt-bar");
  const image = page.getByRole("radio", { name: "Изображение" });
  const video = page.getByRole("radio", { name: "Видео" });
  await expect(image).toBeChecked();

  // Вкладка «Видео» — фильтр ленты и заодно режим панели.
  await page.getByRole("tab", { name: "Видео" }).tap();
  await expect(bar).toHaveAttribute("data-mode", "video");
  await expect(video).toBeChecked();

  // Значки слева вверху: касание переключает режим, вкладка при этом не меняется.
  await image.tap();
  await expect(bar).toHaveAttribute("data-mode", "image");
  await expect(page.getByRole("tab", { name: "Видео" })).toHaveAttribute("aria-selected", "true");

  // Пустая вкладка «Видео»: «Создать видео» ставит панель в видео и фокус в поле.
  await expect(page.getByText("Видео пока нет")).toBeVisible();
  await page.getByRole("button", { name: "Создать видео" }).tap();
  await expect(bar).toHaveAttribute("data-mode", "video");
  await expect(page.getByLabel("Промпт")).toBeFocused();

  // «Изображения» — в картинки, «Все» режим не меняет.
  await page.getByRole("tab", { name: "Изображения" }).tap();
  await expect(bar).toHaveAttribute("data-mode", "image");
  await expect(page.getByRole("button", { name: "Создать изображение" })).toBeVisible();
  await video.tap();
  await page.getByRole("tab", { name: "Все" }).tap();
  await expect(bar).toHaveAttribute("data-mode", "video");
  await expect(page.getByTestId("empty-create")).toHaveCount(0);

  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const mode = page.getByTestId("mode-switch");
    await expect(mode).toBeInViewport();
    // Значки — первыми, ряд вложений начинается правее них и прокручивается, не залезая под них.
    const strip = page.getByTestId("reference-strip");
    await strip.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
    const modeBox = (await mode.boundingBox())!;
    expect(modeBox.x + modeBox.width).toBeLessThanOrEqual((await strip.boundingBox())!.x);
    expect(await strip.evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
    for (const radio of [image, video]) {
      const b = (await radio.boundingBox())!;
      expect(b.width).toBeGreaterThanOrEqual(44);
      expect(b.height).toBeGreaterThanOrEqual(44);
    }
    await shootBar(page, `mode-switch-phone-${width}-video`);
    await image.tap();
    await shootBar(page, `mode-switch-phone-${width}-image`);
    await video.tap();
  }
});

test("компьютер: значки режима слева вверху панели, до «+», вкладки ставят режим", async ({ page }) => {
  await signIn(page);
  const bar = page.getByTestId("prompt-bar");
  await page.getByRole("tab", { name: "Видео" }).click();
  await expect(bar).toHaveAttribute("data-mode", "video");
  const mode = (await page.getByTestId("mode-switch").boundingBox())!;
  const panel = (await bar.boundingBox())!;
  expect(mode.x).toBeLessThan(panel.x + 40);
  expect(mode.y).toBeLessThan(panel.y + 40);
  expect(mode.x + mode.width).toBeLessThanOrEqual((await page.getByTestId("reference-strip").boundingBox())!.x);
  await shootBar(page, "mode-switch-desktop-video");
  await page.getByRole("tab", { name: "Изображения" }).click();
  await expect(bar).toHaveAttribute("data-mode", "image");
  await shootBar(page, "mode-switch-desktop-image");
});
