import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Выкладка новой версии, пока вкладка открыта (src/lib/staleBuildReload.ts, src/lib/lazyChunk.tsx).
// 1) Поток событий назвал другую сборку — вкладка обновляется сама, когда человек затих; промпт и адрес на месте.
// 2) Кусок раздела после выкладки не нашёлся (404) — вместо пустого экрана подсказка, затем обновление; раздел открыт.
// Сроки — подменёнными часами браузера; правила выбора момента целиком — в tests/unit/new-build-reload.test.ts.

const NEW_ENTRY = "/assets/main-next-release.js";

/** Вкладка «со старым кодом»: открыта ли она ещё (метка пропадает при обновлении страницы). */
const markTab = (page: Page) => page.evaluate(() => ((window as { openedBeforeRelease?: true }).openedBeforeRelease = true));
const tabReloaded = (page: Page) =>
  page.evaluate(() => (window as { openedBeforeRelease?: true }).openedBeforeRelease !== true).catch(() => false); // посреди обновления — ещё нет

test("выкладка при открытой вкладке: обновление в тишине, промпт и раздел на месте, без пустого экрана", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `release-${unique}@test.local`, balance: 1_000 } });

  // Копия после выкладки: называет новую сборку и отдаёт страницу с ней (проверка перед обновлением).
  await page.route("**/api/events*", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: `: connected\nretry: 600000\n\nevent: build\ndata: ${JSON.stringify({ entry: NEW_ENTRY })}\n\n`,
    }),
  );
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      if (route.request().resourceType() !== "fetch") return route.continue();
      await route.fulfill({ status: 200, contentType: "text/html", body: `<!doctype html><script type="module" crossorigin src="${NEW_ENTRY}"></script>` });
    },
  );

  await page.clock.install();
  await page.goto("/");
  const prompt = page.getByLabel("Промпт");
  await prompt.fill("Кот на подоконнике в лучах заката");
  await markTab(page);

  // Человек только что печатал — страница не обновляется.
  await page.clock.fastForward(30_000);
  expect(await tabReloaded(page)).toBe(false);
  // Минута тишины — обновилась сама; промпт на месте.
  await page.clock.fastForward(40_000);
  await expect.poll(() => tabReloaded(page)).toBe(true);
  await expect(prompt).toHaveText("Кот на подоконнике в лучах заката");
  // Открылась та же сборка (попали на старую копию; «новая» только в этом тесте) — не по кругу: повтор не раньше паузы.
  await markTab(page);
  await page.clock.fastForward(90_000);
  expect(await tabReloaded(page)).toBe(false);

  // Кусок раздела «Отзывы и пожелания» (в простое готовятся только просмотр, «Настройки» и «Помощь») после выкладки не найден — подсказка, а не пустой экран.
  const loaded = new Set(await page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name)));
  // Пока вкладка не обновилась, новых кусков «нет на сервере»; после обновления сервер отдаёт их, как новая копия.
  const missing = new Set<string>();
  let reloaded = false;
  page.on("request", (request) => void (request.isNavigationRequest() && (reloaded = true)));
  await page.route("**/assets/*.js", (route) => {
    const url = route.request().url();
    if (reloaded || loaded.has(url)) return route.continue();
    missing.add(url);
    return route.fulfill({ status: 404, body: "" });
  });
  // Человек только что нажимал клавиши — обновление подождёт пару секунд тишины, и подсказку видно.
  await page.keyboard.press("Shift");
  await page.evaluate(() => {
    history.pushState(null, "", "/settings");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  const notice = page.getByRole("status").filter({ hasText: "Не получилось загрузить раздел" });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("button", { name: "Повторить" })).toBeVisible();
  expect(missing.size).toBeGreaterThan(0);

  // Через пару секунд тишины — обновление; раздел открыт уже новым кодом.
  await expect.poll(() => tabReloaded(page)).toBe(true);
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { name: "Настройки" })).toBeVisible();
});

// Кусков просмотра и настроек на сервере нет (выкладка прошла, вкладка старая): подготовка в простое и по наведению сдаётся тихо.
// Запросов за кодом мало, журнал ошибок чист, а явное открытие показывает подсказку и обновляет страницу.
test("кусков просмотра и настроек нет на сервере: подготовка тихая и не повторяется, открытие — подсказка и обновление", async ({ page }) => {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `missing-chunks-${unique}@test.local`, balance: 1_000_000 } });
  expect((await page.request.post("/api/generations", { data: launchBody({ count: 4, prompt: "кусок не нашёлся" }) })).status()).toBe(201);

  const requestedMissing = new Map<string, number>();
  const errorReports: string[] = [];
  let navigations = 0;
  const reloadedPage = () => navigations > 1;
  page.on("request", (request) => {
    if (request.isNavigationRequest()) navigations += 1;
    if (new URL(request.url()).pathname === "/api/client-errors") errorReports.push(request.postData() ?? "");
  });
  // Куски просмотра и настроек (в сборке — assets/viewer-<хэш>.js и settings-<хэш>.js): до обновления страницы их «нет», после — есть.
  await page.route(/\/assets\/(viewer|settings)-[\w-]{8}\.js$/, async (route) => {
    if (reloadedPage()) return route.continue();
    const url = route.request().url();
    requestedMissing.set(url, (requestedMissing.get(url) ?? 0) + 1);
    return route.fulfill({ status: 404, body: "" });
  });

  // Сервер уже отдаёт другую сборку: проверка «вышла ли новая версия» это видит, и страница обновится.
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      if (route.request().resourceType() !== "fetch") return route.continue();
      await route.fulfill({ status: 200, contentType: "text/html", body: `<!doctype html><script type="module" crossorigin src="${NEW_ENTRY}"></script>` });
    },
  );

  await page.goto("/");
  await expect(page.locator(".feed-card")).toHaveCount(4, { timeout: 30_000 });
  // Простой: подготовка пробует оба куска и получает 404.
  await expect.poll(() => requestedMissing.size, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(1_500);
  const afterIdle = [...requestedMissing.values()].reduce((sum, count) => sum + count, 0);

  // Наведение (с паузой) на сто карточек и на пункт меню «Настройки»: новых запросов за кодом нет.
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) {
      await page.locator(".feed-card a").nth(i).hover();
      await page.waitForTimeout(300);
    }
    await page.getByRole("link", { name: "Настройки" }).hover();
    await page.waitForTimeout(300);
  }
  await page.mouse.move(2, 2);
  await page.waitForTimeout(500);
  expect([...requestedMissing.values()].reduce((sum, count) => sum + count, 0), "после тихого сбоя наведение код не запрашивает").toBe(afterIdle);
  // Vite просит кусок дважды за одну попытку: ссылкой предзагрузки и самим импортом. Больше — значит, повторы.
  expect(afterIdle, "в простое — одна попытка на кусок, без повторов").toBeLessThanOrEqual(requestedMissing.size * 2);
  expect(errorReports, "журнал ошибок чист: подготовка заранее не ошибка").toEqual([]);
  expect(reloadedPage(), "страница не обновлялась сама из-за тихих сбоев").toBe(false);

  // Человек открывает настройки сам: подсказка «Не получилось загрузить раздел», затем обновление — и раздел открыт новым кодом.
  await page.getByRole("link", { name: "Настройки" }).click();
  const notice = page.getByRole("status").filter({ hasText: "Не получилось загрузить раздел" });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("button", { name: "Повторить" })).toBeVisible();
  await expect.poll(reloadedPage, { timeout: 15_000 }).toBe(true);
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("settings-appearance")).toBeVisible();
});
