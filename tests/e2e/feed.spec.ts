import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// US4: вкладки «Все / Изображения / Избранное» со счётчиками, догрузка при прокрутке, телефон без
// горизонтальной прокрутки. Данные — запуски на подделке провайдера; сердечко — PUT/DELETE
// /api/results/:id/favorite (то же, что нажимает экран просмотра, S6).

const uniqueEmail = (label: string) => `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;

async function signInWithResults(page: Page, launches: number): Promise<string[]> {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail("feed"), balance: 1_000_000 } });
  const ids: string[] = [];
  for (let i = 0; i < launches; i++) {
    const response = await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: `картинка ${i}` }) });
    expect(response.status()).toBe(201);
    ids.push(...(await response.json()).results.map((r: { id: string }) => r.id));
  }
  return ids;
}

const setFavorite = (page: Page, id: string, value = true) =>
  value ? page.request.put(`/api/results/${id}/favorite`) : page.request.delete(`/api/results/${id}/favorite`);

const cards = (page: Page) => page.locator(".feed-card");
const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const scrollFeedToEnd = (page: Page) =>
  page.getByLabel("Результаты").evaluate((el) => el.scrollTo({ top: el.scrollHeight }));

test("вкладки со счётчиками, догрузка при прокрутке, избранное появляется во вкладке", async ({ page }) => {
  const ids = await signInWithResults(page, 16); // 64 результата
  await page.goto("/");
  // Подделка готовит картинки по очереди, а соседние тесты грузят тот же сервер: ждём готовности явно — числом готовых
  // карточек. «Ни одной в работе» верно и до загрузки ленты, поэтому оно только следом.
  await expect(cards(page)).toHaveCount(40, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);

  // Догрузка порциями: прокрутили до конца — пришло остальное, без повторов.
  await scrollFeedToEnd(page);
  await expect(cards(page)).toHaveCount(64);

  // Счётчики на вкладках; в «Избранном» пока пусто.
  await expect(tab(page, "Все")).toContainText("64");
  await expect(tab(page, "Изображения")).toContainText(/\d/);
  await expect(page.getByTestId("feed")).toBeVisible();

  // Сердечко ставится где угодно (здесь — через API): две картинки во «Избранном».
  const [first, second, third] = [ids[10]!, ids[20]!, ids[30]!];
  await setFavorite(page, first);
  await setFavorite(page, second);
  await tab(page, "Избранное").click();
  await expect(cards(page)).toHaveCount(2);

  // Тихое обновление: новое избранное приходит само, когда вкладку открывают снова. Последнее добавленное — первым.
  await setFavorite(page, third);
  await tab(page, "Все").click();
  await tab(page, "Избранное").click();
  await expect(cards(page)).toHaveCount(3);
  await expect(tab(page, "Избранное")).toContainText("3");

  // Переключение мгновенное: «Все» уже загружена, показывается сразу, до ответа сервера.
  await page.route("**/api/feed**", (route) => route.abort());
  await tab(page, "Все").click();
  await expect(cards(page)).toHaveCount(64, { timeout: 500 });
  await tab(page, "Изображения").click();
  await expect(cards(page)).toHaveCount(40, { timeout: 500 }); // первая порция уже ждала в кэше
  await page.unroute("**/api/feed**");
  await scrollFeedToEnd(page);
  await expect(cards(page)).toHaveCount(64);

  // Пустое «Избранное» после снятия сердечек.
  for (const id of [first, second, third]) await setFavorite(page, id, false);
  await tab(page, "Избранное").click();
  await expect(page.getByText("В избранном пока ничего нет")).toBeVisible();
});

/** Пометить нынешние карточки и их картинки, чтобы потом проверить: те же элементы страницы, картинки не грузятся заново. */
const markCards = (page: Page) =>
  page.evaluate(() => {
    // Дальние карточки ждут очереди картинок (image-queue.ts): сверяем только уже показанные картинки.
    const marked = [...document.querySelectorAll<HTMLElement>(".feed-card")].map((el) => {
      const img = el.querySelector("img");
      return { el, img: img?.classList.contains("is-loaded") ? img : null };
    });
    (window as unknown as { __marked: typeof marked }).__marked = marked;
    return marked.length;
  });
const recreatedCards = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __marked: { el: HTMLElement; img: HTMLImageElement | null }[] }).__marked.filter(
      ({ el, img }) => !el.isConnected || (img !== null && (!img.isConnected || !img.classList.contains("is-loaded"))),
    ).length,
  );

/**
 * Где стоят первые `count` карточек ленты: колонка (по порядку слева) и ряд (по порядку сверху).
 * У подделки все картинки 1:1, поэтому правильная раскладка — ряды слева направо в порядке ленты.
 */
const placesOf = (page: Page, ids: string[]) =>
  page.evaluate((ids) => {
    const boxes = ids.map((id) => document.querySelector(`a.result-card[href^="/r/${id}"]`)!.getBoundingClientRect());
    const all = [...document.querySelectorAll(".feed-card")].map((el) => el.getBoundingClientRect());
    const lefts = [...new Set(all.map((box) => Math.round(box.left)))].sort((a, b) => a - b);
    const tops = [...new Set(boxes.map((box) => Math.round(box.top)))].sort((a, b) => a - b);
    return boxes.map((box) => [lefts.indexOf(Math.round(box.left)), tops.indexOf(Math.round(box.top))]);
  }, ids);
const rowsInFeedOrder = (count: number, columns: number) =>
  Array.from({ length: count }, (_, index) => [index % columns, Math.floor(index / columns)]);

test("новое — в левом верхнем углу, дальше по порядку ленты; старые карточки не пересоздаются и картинки не грузятся заново", async ({ page }) => {
  await signInWithResults(page, 11); // 44: первая порция 40 и догрузка
  await page.goto("/");
  await expect(cards(page)).toHaveCount(40, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  const columns = Number(await page.getByTestId("feed").getAttribute("data-columns"));
  const firstIds = async () => ((await (await page.request.get("/api/feed")).json()).items as { id: string }[]).map((item) => item.id);
  const rows = rowsInFeedOrder(columns * 2 + 1, columns);
  await expect.poll(async () => placesOf(page, (await firstIds()).slice(0, rows.length))).toEqual(rows);
  expect(await markCards(page)).toBe(40);
  const oldImages = new Set(await page.locator(".feed-card img").evaluateAll((imgs) => imgs.map((img) => (img as HTMLImageElement).currentSrc).filter(Boolean)));
  const reloaded: string[] = [];
  page.on("request", (request) => oldImages.has(request.url()) && reloaded.push(request.url()));

  await page.getByLabel("Промпт").fill("новая сверху");
  await page.getByTestId("run-button").click();
  await expect(cards(page)).toHaveCount(42, { timeout: 15_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  const fresh = (await firstIds()).slice(0, 2);
  await expect.poll(async () => placesOf(page, (await firstIds()).slice(0, rows.length))).toEqual(rows);
  expect(await page.locator(`a.result-card[href^="/r/${fresh[0]}"]`).getAttribute("aria-label")).toBe("Открыть: новая сверху");
  expect(await recreatedCards(page)).toBe(0);

  // Догрузка снизу не трогает то, что выше.
  await scrollFeedToEnd(page);
  await expect(cards(page)).toHaveCount(46);
  expect(await recreatedCards(page)).toBe(0);
  await expect.poll(async () => placesOf(page, (await firstIds()).slice(0, rows.length))).toEqual(rows);
  expect(reloaded).toEqual([]);
});

test("закрытый просмотр возвращает на ту же вкладку и то же место в ленте", async ({ page }) => {
  const ids = await signInWithResults(page, 6);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(24, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  // В избранное — только готовые работы.
  for (const id of ids.slice(0, 20)) expect((await setFavorite(page, id)).ok()).toBe(true);
  await page.reload();
  await expect(cards(page)).toHaveCount(24, { timeout: 20_000 });
  const feed = page.getByLabel("Результаты");

  for (const [name, query] of [["Все", ""], ["Избранное", "?tab=favorites"]] as const) {
    await tab(page, name).click();
    await expect(page).toHaveURL(new RegExp(`/${query.replace("?", "\\?")}$`));
    await feed.evaluate((el) => el.scrollTo({ top: 700 }));
    await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBe(700);
    // Открываем карточку, что сейчас на экране, без прокрутки к ней.
    await feed.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = [0.2, 0.4, 0.6, 0.8]
        .map((x) => document.elementFromPoint(box.left + box.width * x, box.top + 200)?.closest<HTMLElement>("a.result-card"))
        .find(Boolean);
      hit!.click();
    });
    await expect(page.getByTestId("viewer")).toBeVisible();
    await page.getByRole("button", { name: "Закрыть" }).click();
    await expect(page).toHaveURL(new RegExp(`/${query.replace("?", "\\?")}$`));
    await expect(tab(page, name)).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBe(700);
  }
});

test("лента под открытым просмотром неактивна: Tab не уходит в неё, Escape закрывает, прокрутка на месте", async ({ page }) => {
  await signInWithResults(page, 6);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(24, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  const feed = page.getByLabel("Результаты");
  await feed.evaluate((el) => el.scrollTo({ top: 700 }));
  await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBe(700);
  // Открываем карточку, что сейчас на экране, без прокрутки к ней.
  await feed.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = [0.2, 0.4, 0.6, 0.8]
      .map((x) => document.elementFromPoint(box.left + box.width * x, box.top + 200)?.closest<HTMLElement>("a.result-card"))
      .find(Boolean);
    hit!.click();
  });
  const viewer = page.getByTestId("viewer");
  await expect(viewer).toBeVisible();
  await expect(page.getByRole("main", { name: "Лента результатов" })).toHaveAttribute("inert", "");

  // Фокус ходит только по просмотру: лента под ним его не получает.
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.closest(".feed-panel") ?? null)).toBeNull();
  }
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBe(700);
});

test("телефон: лента держит место прокрутки после просмотра — Escape, крестик, «назад» @phone @phone-only", async ({ page }) => {
  await signInWithResults(page, 4);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(16, { timeout: 20_000 });
  await expect(page.getByTestId("card-pending")).toHaveCount(0);
  const feed = page.getByLabel("Результаты");

  for (const close of ["escape", "button", "back"] as const) {
    await feed.evaluate((el) => el.scrollTo({ top: 700 }));
    await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBe(700);
    // Касание карточки, что сейчас на экране: tap() по локатору сам прокрутил бы ленту к ней.
    const point = await feed.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const card = [0.25, 0.75]
        .map((x) => document.elementFromPoint(box.left + box.width * x, box.top + 150)?.closest<HTMLElement>("a.result-card"))
        .find(Boolean)!;
      const rect = card.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: Math.max(rect.top, box.top) + 20 };
    });
    await page.touchscreen.tap(point.x, point.y);
    await expect(page.getByTestId("viewer")).toBeVisible();
    if (close === "escape") await page.keyboard.press("Escape");
    else if (close === "button") await page.getByTestId("viewer").getByRole("button", { name: "Закрыть" }).tap();
    else await page.goBack();
    await expect(page.getByTestId("viewer")).toHaveCount(0);
    await expect.poll(() => feed.evaluate((el) => el.scrollTop), { message: close }).toBe(700);
  }
});

test("телефон: лента, начатая с пустой, — 2 колонки, и после пустой вкладки тоже @phone @phone-only", async ({ page }) => {
  await page.request.post("/api/test/login", { data: { email: uniqueEmail("feed-empty"), balance: 1_000_000 } });
  await page.goto("/");
  await expect(page.getByText("Здесь пока ничего нет")).toBeVisible();
  await page.getByLabel("Промпт").fill("первая картинка");
  await page.getByTestId("run-button").click();
  await expect(cards(page)).not.toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByTestId("feed")).toHaveAttribute("data-columns", "2");

  await tab(page, "Избранное").click();
  await expect(page.getByText("В избранном пока ничего нет")).toBeVisible();
  await tab(page, "Все").click();
  await expect(page.getByTestId("feed")).toHaveAttribute("data-columns", "2");
});

test("телефон: нет горизонтальной прокрутки, цели не меньше 44 px, панель промпта видна при клавиатуре @phone @phone-only", async ({ page }) => {
  await signInWithResults(page, 3);
  await page.goto("/");
  await expect(cards(page)).toHaveCount(12, { timeout: 20_000 });
  await expect(tab(page, "Избранное")).toBeVisible();

  const overflow = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
    feed: (() => {
      const el = document.querySelector<HTMLElement>("[aria-label='Результаты']")!;
      return el.scrollWidth - el.clientWidth;
    })(),
  }));
  expect(overflow).toEqual({ page: 0, body: 0, feed: 0 });

  for (const name of ["Все", "Изображения", "Избранное"]) {
    const box = (await tab(page, name).boundingBox())!;
    expect(box.height, name).toBeGreaterThanOrEqual(44);
    expect(box.width, name).toBeGreaterThanOrEqual(44);
  }
  const run = (await page.getByTestId("run-button").boundingBox())!;
  expect(run.height).toBeGreaterThanOrEqual(44);

  // Экранная клавиатура забирает часть высоты: панель остаётся целиком на экране.
  await page.getByLabel("Промпт").focus();
  await page.setViewportSize({ width: 390, height: 460 });
  const bar = page.getByTestId("prompt-bar");
  await expect(bar).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("run-button")).toBeInViewport({ ratio: 1 });
});
