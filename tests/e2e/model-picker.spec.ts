import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";

// «Мои модели» в окне выбора модели (specs/013-my-models): поиск, звёздочка, «Выбрано сейчас», перетаскивание,
// набор в аккаунте. Новичок получает стартовый набор: GPT Image 2.5 Sunburst, Nano Banana 2.1, Nano Banana Pro, Seedream 5.5.

async function signIn(page: Page, prefix = "my-models") {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${prefix}-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await expect(page.getByTestId("prompt-bar")).toBeVisible();
}

const modelButton = (page: Page) => page.getByRole("button", { name: /^Модель:/ });
const picker = (page: Page) => page.getByRole("dialog", { name: "Модель" });
const mine = (page: Page) => picker(page).getByRole("region", { name: "Мои модели" });
const all = (page: Page) => picker(page).getByRole("region", { name: "Все модели" });
// Код окна выбора модели — отдельный кусок: при первом открытии список появляется на мгновение позже клика.
const rowNames = async (region: Locator) => {
  await expect(region).toBeVisible();
  return region.locator(".model-row__title-text").allInnerTexts();
};
const saved = (page: Page) => page.waitForResponse((r) => r.url().includes("/api/model-sets/") && r.request().method() === "PATCH" && r.ok());

test("поиск: русская раскладка, «Найдено», пусто с «Очистить поиск», Esc очищает и закрывает", async ({ page }) => {
  await signIn(page);
  await modelButton(page).click();
  const search = picker(page).getByRole("searchbox", { name: "Найти модель" });
  // На компьютере курсор сразу в поле.
  await expect(search).toBeFocused();

  await search.fill("нано банана");
  const found = picker(page).getByRole("region", { name: "Найдено" });
  // Все 6 моделей семейства Nano Banana находятся по запросу в русской раскладке.
  await expect(found).toContainText("Найдено: 6");
  expect(await rowNames(found)).toEqual(["Nano Banana 2.1", "Nano Banana Pro", "Nano Banana 3", "Nano Banana 2", "Nano Banana 2 Lite", "Nano Banana"]);
  await expect(mine(page)).toHaveCount(0);

  await search.fill("квазар");
  await expect(picker(page)).toContainText("Ничего не нашлось по запросу «квазар»");
  await picker(page).getByRole("button", { name: "Очистить поиск" }).click();
  await expect(search).toHaveValue("");
  await expect(mine(page)).toBeVisible();
  await expect(all(page)).toBeVisible();

  // Стрелка вниз из поля — к первой строке, Enter выбирает.
  await search.fill("seedream 5.0 pro");
  await search.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(picker(page)).toHaveCount(0);
  await expect(modelButton(page)).toHaveAccessibleName("Модель: Seedream 5.0 Pro");

  // Первый Esc очищает запрос, второй закрывает окно; открыли снова — поле пустое.
  await modelButton(page).click();
  await search.fill("клинг");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(picker(page)).toBeVisible();
  await search.fill("гпт");
  await expect(picker(page).getByRole("region", { name: "Найдено" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await modelButton(page).click();
  await expect(search).toHaveValue("");
});

test("звёздочка: модель в наборе сразу и после обновления, выбор не меняется; «Убрать» с «Вернуть»; видео отдельно", async ({ page }) => {
  await signIn(page);
  await modelButton(page).click();
  // Выбранная по умолчанию GPT Image 2.6 Sunburst не в наборе — строка «Выбрано сейчас».
  await expect(picker(page).getByRole("region", { name: "Выбрано сейчас" })).toContainText("GPT Image 2.6 Sunburst");
  expect(await rowNames(mine(page))).toEqual(["GPT Image 2.5 Sunburst", "Nano Banana 2.1", "Nano Banana Pro", "Seedream 5.5"]);

  const save = saved(page);
  await all(page).getByRole("button", { name: "Добавить в мои модели: FLUX 3 Image" }).click();
  await save;
  await expect(picker(page)).toBeVisible();
  expect(await rowNames(mine(page))).toContain("FLUX 3 Image");
  // В «Всех моделях» строка осталась, звёздочка закрашена.
  await expect(all(page).getByRole("button", { name: "Убрать из моих моделей: FLUX 3 Image" })).toHaveAttribute("aria-pressed", "true");
  await expect(modelButton(page)).toHaveAccessibleName("Модель: GPT Image 2.6 Sunburst");

  await page.reload();
  await modelButton(page).click();
  expect(await rowNames(mine(page))).toContain("FLUX 3 Image");

  const removed = saved(page);
  await mine(page).getByRole("button", { name: "Убрать из моих моделей: Nano Banana 2.1" }).click();
  await removed;
  expect(await rowNames(mine(page))).not.toContain("Nano Banana 2.1");
  await expect(picker(page).getByRole("status")).toContainText("Модель убрана");
  await picker(page).getByRole("status").getByRole("button", { name: "Вернуть" }).click();
  await expect.poll(() => rowNames(mine(page))).toContain("Nano Banana 2.1");
  await page.keyboard.press("Escape");

  // Набор видео — свой: в нём ничего из картинок (админка в соседнем тесте может добавить видео-новинку).
  await page.getByRole("radio", { name: "Видео" }).click();
  await modelButton(page).click();
  const videos = await rowNames(mine(page));
  expect(videos).toEqual(expect.arrayContaining(["Kling 4.0", "Seedance 2.5"]));
  expect(videos).not.toContain("FLUX 3 Image");
});

test("перетаскивание с клавиатуры закрепляет порядок, «Вернуть по частоте» снимает", async ({ page }) => {
  await signIn(page);
  await modelButton(page).click();
  const grip = mine(page).getByRole("button", { name: "Переместить: GPT Image 2.5 Sunburst" });
  await grip.focus();
  const save = saved(page);
  await page.keyboard.press("ArrowDown");
  await save;
  expect(await rowNames(mine(page))).toEqual(["Nano Banana 2.1", "GPT Image 2.5 Sunburst", "Nano Banana Pro", "Seedream 5.5"]);
  await expect(grip).toBeFocused();
  await expect(picker(page)).toContainText("Порядок закреплён");

  await page.reload();
  await modelButton(page).click();
  expect(await rowNames(mine(page))).toEqual(["Nano Banana 2.1", "GPT Image 2.5 Sunburst", "Nano Banana Pro", "Seedream 5.5"]);
  const back = saved(page);
  await picker(page).getByRole("button", { name: "Вернуть по частоте" }).click();
  await back;
  await expect(picker(page)).not.toContainText("Порядок закреплён");
});

test("перетаскивание мышью за ручку", async ({ page }) => {
  await signIn(page);
  await modelButton(page).click();
  const handle = mine(page).getByRole("button", { name: "Переместить: Seedream 5.5" });
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const to = (await mine(page).locator(".model-row").first().boundingBox())!;
  const save = saved(page);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) await page.mouse.move(from.x + from.width / 2, from.y + (to.y + 4 - from.y) * (step / 10));
  await page.mouse.up();
  await save;
  expect((await rowNames(mine(page)))[0]).toBe("Seedream 5.5");
  await expect(picker(page)).toBeVisible();
});

async function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) {
  await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });
}

test("телефон: шторка без клавиатуры, звёздочка, перетаскивание пальцем не закрывает шторку @phone-only @phone", async ({ page }) => {
  await signIn(page);
  await modelButton(page).tap();
  const search = picker(page).getByRole("searchbox", { name: "Найти модель" });
  await expect(search).toBeVisible();
  await expect(search).not.toBeFocused();

  const save = saved(page);
  await all(page).getByRole("button", { name: "Добавить в мои модели: FLUX 3 Image" }).tap();
  await save;
  await expect(picker(page)).toBeVisible();
  expect(await rowNames(mine(page))).toContain("FLUX 3 Image");

  const cdp = await page.context().newCDPSession(page);
  const handle = mine(page).getByRole("button", { name: "Переместить: Nano Banana Pro" });
  await handle.scrollIntoViewIfNeeded();
  const grip = (await handle.boundingBox())!;
  const top = (await mine(page).locator(".model-row").first().boundingBox())!;
  const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
  const scrolled = await picker(page).evaluate((el) => el.querySelector(".yk-sheet")?.scrollTop ?? 0);
  const moved = saved(page);
  await touch(cdp, "touchStart", [start]);
  for (let step = 1; step <= 10; step++) await touch(cdp, "touchMove", [{ x: start.x, y: start.y + (top.y + 4 - start.y) * (step / 10) }]);
  await touch(cdp, "touchEnd", []);
  await moved;
  expect((await rowNames(mine(page)))[0]).toBe("Nano Banana Pro");
  await expect(picker(page)).toBeVisible();
  expect(await picker(page).evaluate((el) => el.querySelector(".yk-sheet")?.scrollTop ?? 0)).toBe(scrolled);

  // Строка выбирает модель и закрывает шторку.
  await all(page).getByText("Seedream 5.0 Pro", { exact: true }).tap();
  await expect(picker(page)).toHaveCount(0);
  await expect(modelButton(page)).toHaveAccessibleName(/Seedream 5.0 Pro/);
});
