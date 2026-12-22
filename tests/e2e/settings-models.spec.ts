import { expect, test, type CDPSession, type Page } from "@playwright/test";

// Раздел настроек «Мои модели» (specs/013-my-models, US4): убрать с «Вернуть», добавить, переставить, режим порядка;
// окно выбора показывает то же самое.

async function signIn(page: Page) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `settings-models-${unique}@test.local`, balance: 100_000 } });
}

const section = (page: Page) => page.getByTestId("settings-models");
const setList = (page: Page) => section(page).getByRole("list", { name: "В наборе" });
const setNames = (page: Page) => setList(page).locator(".my-models__name").allInnerTexts();
const saved = (page: Page) => page.waitForResponse((r) => r.url().includes("/api/model-sets/") && r.request().method() === "PATCH" && r.ok());

test("убрать с «Вернуть», добавить, переставить — окно выбора показывает то же", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  await page.getByRole("navigation", { name: "Разделы настроек" }).getByRole("link", { name: "Мои модели" }).click();
  await expect(page).toHaveURL(/\/settings\/models$/);
  expect(await setNames(page)).toEqual(["GPT Image 2.5 Sunburst", "Nano Banana 2.1", "Nano Banana Pro", "Seedream 5.5"]);
  await expect(section(page).getByRole("radio", { name: "По частоте" })).toBeChecked();

  const removed = saved(page);
  await setList(page).getByRole("button", { name: "Убрать: Nano Banana 2.1" }).click();
  await removed;
  expect(await setNames(page)).not.toContain("Nano Banana 2.1");
  await expect(page.getByText("Модель убрана")).toBeVisible();
  const restored = saved(page);
  await page.getByRole("button", { name: "Вернуть", exact: true }).click();
  await restored;
  await expect.poll(() => setNames(page)).toContain("Nano Banana 2.1");

  const added = saved(page);
  await section(page).getByRole("list", { name: "Добавить" }).getByRole("button", { name: "Добавить: FLUX 3 Image" }).click();
  await added;
  await expect.poll(() => setNames(page)).toContain("FLUX 3 Image");

  const moved = saved(page);
  await setList(page).getByRole("button", { name: "Переместить: FLUX 3 Image" }).focus();
  await page.keyboard.press("ArrowUp");
  await moved;
  await expect(section(page).getByRole("radio", { name: "Свой порядок" })).toBeChecked();
  const order = await setNames(page);
  expect(order.indexOf("FLUX 3 Image")).toBe(order.length - 2);

  // Окно выбора — тот же набор и порядок.
  await page.goto("/");
  await page.getByRole("button", { name: /^Модель:/ }).click();
  const mine = page.getByRole("dialog", { name: "Модель" }).getByRole("region", { name: "Мои модели" });
  await expect(mine).toBeVisible();
  expect(await mine.locator(".model-row__title-text").allInnerTexts()).toEqual(order);

  // Видео — свой набор.
  await page.goto("/settings/models");
  await section(page).getByRole("radio", { name: "Видео" }).click();
  expect(await setNames(page)).toEqual(expect.arrayContaining(["Kling 4.0", "Seedance 2.5"]));
  expect(await setNames(page)).not.toContain("FLUX 3 Image");

  // Режим «По частоте» вернуть можно и здесь.
  await section(page).getByRole("radio", { name: "Картинки" }).click();
  const mode = saved(page);
  await section(page).getByRole("radio", { name: "По частоте" }).click();
  await mode;
  await expect(section(page).getByRole("radio", { name: "По частоте" })).toBeChecked();
});

test("пустой набор: подсказка и список «Добавить»", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings/models");
  for (const name of ["GPT Image 2.5 Sunburst", "Nano Banana 2.1", "Nano Banana Pro", "Seedream 5.5"]) {
    const done = saved(page);
    await setList(page).getByRole("button", { name: `Убрать: ${name}` }).click();
    await done;
  }
  await expect(section(page)).toContainText("Здесь будут модели, которыми вы пользуетесь чаще всего. Добавьте их из списка ниже");
  await expect(section(page).getByRole("list", { name: "Добавить" }).getByRole("button", { name: "Добавить: Seedream 5.5" })).toBeVisible();
});

async function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) {
  await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });
}

test("телефон: разделы влезают, убрать касанием, перетащить пальцем @phone-only @phone", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings/models");
  const nav = page.getByRole("navigation", { name: "Разделы настроек" });
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  const cdp = await page.context().newCDPSession(page);
  const handle = setList(page).getByRole("button", { name: "Переместить: Seedream 5.5" });
  await handle.scrollIntoViewIfNeeded();
  const grip = (await handle.boundingBox())!;
  const top = (await setList(page).locator("li").first().boundingBox())!;
  const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  const moved = saved(page);
  await touch(cdp, "touchStart", [start]);
  for (let step = 1; step <= 10; step++) await touch(cdp, "touchMove", [{ x: start.x, y: start.y + (top.y + 4 - start.y) * (step / 10) }]);
  await touch(cdp, "touchEnd", []);
  await moved;
  expect((await setNames(page))[0]).toBe("Seedream 5.5");

  const removed = saved(page);
  await setList(page).getByRole("button", { name: "Убрать: Nano Banana Pro" }).tap();
  await removed;
  expect(await setNames(page)).not.toContain("Nano Banana Pro");
});
