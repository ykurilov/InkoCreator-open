import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { launchBody } from "../helpers/generations";
import { animationsSettled, expectReachable, expectTabCycle } from "../helpers/viewer";

// «Редактор» 018 (specs/018-image-lightroom): части интерфейса работают вместе — вкладки, разделы, кривая, оттенки,
// тонирование, стили, «До», гистограмма, «Сохранить» отправляет рецепт целиком. Телефон — полоса групп, шторка одной
// группы, касания, цели ≥ 44 px. Пиксели и расчёт стилей — в тестах движка; логика черновика — в unit.

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Кот на подоконнике" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

/**
 * «Сохранить» ловится по пути: запрос проверяет тест, ответ — исходная работа (рецепт сервер начинает принимать с
 * этапом движка; здесь проверяется, что экран отправляет).
 */
async function catchSave(page: Page, source: string) {
  const sent: Record<string, unknown>[] = [];
  const result = await (await page.request.get(`/api/results/${source}`)).json();
  await page.route("**/api/image-edits", async (route: Route) => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ result }) });
  });
  return sent;
}

async function shoot(page: Page, name: string) {
  // Переходы, прерванные касанием, «завершаются» отказом — ждём все, какими бы ни закончились.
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

async function touchDrag(page: Page, target: Locator, dx: number, dy = 0) {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: x + (dx * i) / 6, y: y + (dy * i) / 6, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("компьютер: разделы, кривая, оттенки, тонирование, стиль, «До», «Сохранить» — рецепт целиком", async ({ page }) => {
  const source = await readyImage(page, "lr");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const sent = await catchSave(page, source);

  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor.getByTestId("editor-tool-adjust")).toHaveAttribute("aria-selected", "true");
  await expect(editor.getByTestId("editor-histogram")).toBeVisible();
  const save = editor.getByTestId("editor-save");
  await expect(save).toBeDisabled();

  // «Свет» открыт: ползунок — точка у вкладки и раздела; двойной щелчок — снова ноль.
  const exposure = editor.getByTestId("adjust-exposure");
  await exposure.fill("50");
  await expect(exposure).toHaveValue("50");
  await expect(editor.getByTestId("section-light").locator(".editor__dot")).toBeVisible();
  await expect(editor.getByTestId("editor-tool-adjust").locator(".editor__dot")).toBeVisible();
  await expect(save).toBeEnabled();
  await exposure.dblclick();
  await expect(exposure).toHaveValue("0");
  await expect(save).toBeDisabled();
  await exposure.fill("-35");

  // Кривая: щелчок по полю — новая точка (третья, между чёрной и белой).
  await editor.getByTestId("sub-curve").click();
  const curve = editor.getByTestId("curve-box");
  await curve.scrollIntoViewIfNeeded();
  const box = (await curve.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await expect(editor.getByTestId("curve-point-2")).toBeVisible();
  await expect(editor.getByTestId("sub-curve").locator(".editor__dot")).toBeVisible();

  // «Цвет»: по оттенкам и тонирование.
  await editor.getByTestId("section-color").click();
  await editor.getByTestId("sub-mixer").click();
  await editor.getByTestId("mixer-channel-sat").click();
  await editor.getByTestId("mixer-blue-sat").fill("-30");
  await editor.getByTestId("sub-grading").click();
  await editor.getByTestId("grading-wheel-shadows").click();
  const wheel = editor.getByTestId("wheel-shadows");
  await wheel.scrollIntoViewIfNeeded();
  const w = (await wheel.boundingBox())!;
  await page.mouse.click(w.x + w.width * 0.5, w.y + w.height * 0.2);
  await expect(editor.getByTestId("grading-shadows-sat")).not.toHaveValue("0");

  // «До» — клавиша «\» и нажатая картинка.
  const before = editor.getByTestId("editor-before-badge");
  await page.keyboard.down("\\");
  await expect(before).toBeVisible();
  await page.keyboard.up("\\");
  await expect(before).toBeHidden();
  const shot = (await editor.getByTestId("editor-shot").boundingBox())!;
  await page.mouse.move(shot.x + shot.width / 2, shot.y + shot.height / 2);
  await page.mouse.down();
  await expect(before).toBeVisible();
  await page.mouse.up();
  await expect(before).toBeHidden();
  await shoot(page, "desktop-adjust");

  // Стиль: выбранный в рамке, под лентой — сила; ручная экспозиция осталась.
  await editor.getByTestId("editor-tool-looks").click();
  await editor.getByTestId("look-warm-film").click();
  await expect(editor.getByTestId("look-warm-film")).toHaveAttribute("aria-checked", "true");
  await editor.getByTestId("look-amount").fill("60");
  await expect(editor.getByTestId("editor-tool-looks").locator(".editor__dot")).toBeVisible();
  await shoot(page, "desktop-looks");

  await save.click();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохранено в ленте");
  expect(sent).toHaveLength(1);
  const recipe = sent[0]!.recipe as { look: unknown; global: Record<string, number>; curve: unknown; mixer: unknown; grading: Record<string, { sat: number }> };
  expect(sent[0]!.sourceResultId).toBe(source);
  expect(recipe.look).toEqual({ id: "warm-film", amount: 60 });
  expect(recipe.curve).toHaveProperty("rgb");
  expect(recipe.mixer).toEqual({ blue: { sat: -30 } });
  expect(recipe.grading.shadows!.sat).toBeGreaterThan(0);
  expect(sent[0]).not.toHaveProperty("color");
});

test("телефон: полоса групп, шторка одной группы, касания, «До», «Сохранить» видно всегда @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "lr-phone");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const sent = await catchSave(page, source);
  await page.getByTestId("viewer-more").click();
  await page.getByRole("button", { name: "Редактировать" }).click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await animationsSettled(page);

  // Открыт «Свет»; шторка — не больше 40 % экрана; всё, что нажимают, — не меньше 44 px.
  const sheet = editor.getByTestId("sheet-light");
  await expect(sheet).toBeVisible();
  const viewport = page.viewportSize()!;
  expect((await sheet.boundingBox())!.height).toBeLessThanOrEqual(viewport.height * 0.4 + 1);
  const save = editor.getByTestId("editor-save");
  const targets = [save, editor.getByTestId("editor-cancel"), editor.getByTestId("editor-before"), editor.getByTestId("sub-curve"), editor.getByTestId("histogram-toggle")];
  for (const group of ["looks", "light", "color", "detail", "effects", "crop"]) targets.push(editor.getByTestId(`editor-group-${group}`));
  for (const target of targets) expect((await target.boundingBox())!.height, "цель касания не меньше 44 px").toBeGreaterThanOrEqual(44);
  await expectReachable(page, save);

  // Ползунок пальцем: вправо — светлее; у группы — точка.
  const exposure = editor.getByTestId("adjust-exposure");
  expect((await exposure.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await touchDrag(page, exposure, (await exposure.boundingBox())!.width * 0.25);
  await expect.poll(async () => Number(await exposure.inputValue())).toBeGreaterThan(50);
  await expect(editor.getByTestId("editor-group-light").locator(".editor__dot")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));

  // Гистограмма — по кнопке в «Свете».
  await editor.getByTestId("histogram-toggle").tap();
  await expect(editor.getByTestId("editor-histogram")).toBeVisible();
  await shoot(page, "phone-light");

  // «Цвет» → чип «По оттенкам»: шторка меняется, «Сохранить» на месте.
  await editor.getByTestId("editor-group-color").tap();
  await expect(editor.getByTestId("sheet-color")).toBeVisible();
  await editor.getByTestId("sub-mixer").tap();
  await expect(editor.getByTestId("mixer-panel")).toBeVisible();
  await editor.getByTestId("sub-grading").tap();
  await expect(editor.getByTestId("wheel-midtones")).toBeVisible();
  await editor.getByTestId("wheel-midtones").scrollIntoViewIfNeeded();
  await touchDrag(page, editor.getByTestId("wheel-midtones"), 40, -20);
  await expectReachable(page, save);
  await shoot(page, "phone-grading");

  // Стили — одной строкой; касание выбирает.
  await editor.getByTestId("editor-group-looks").tap();
  await editor.getByTestId("look-vivid").tap();
  await expect(editor.getByTestId("look-vivid")).toHaveAttribute("aria-checked", "true");
  await shoot(page, "phone-looks");

  // «До» — держать кнопку.
  const beforeButton = editor.getByTestId("editor-before");
  const b = (await beforeButton.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: b.x + b.width / 2, y: b.y + b.height / 2, id: 0 }] });
  await expect(editor.getByTestId("editor-before-badge")).toBeVisible();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(editor.getByTestId("editor-before-badge")).toBeHidden();

  // Повторное касание группы — шторка убирается, картинке больше места.
  await editor.getByTestId("editor-group-looks").tap();
  await expect(editor.getByTestId("sheet-looks")).toBeHidden();
  await expectReachable(page, save);

  await save.tap();
  await expect(editor).toBeHidden();
  await expect(page.locator(".yk-toast")).toContainText("Сохранено в ленте");
  const recipe = sent[0]!.recipe as { look: { id: string }; global: Record<string, number>; grading: Record<string, { sat: number }> };
  expect(recipe.look.id).toBe("vivid");
  expect(recipe.grading.midtones!.sat).toBeGreaterThan(0);
});

test("правка по прямой ссылке: «Редактировать» продолжает её — исходная и тот же кадр, даже если подробности пришли не сразу", async ({ page }) => {
  const source = await readyImage(page, "lr-resume");
  const { width, height } = (await (await page.request.get(`/api/results/${source}`)).json()) as { width: number; height: number };
  const frame = { left: Math.floor(width / 4), top: Math.floor(height / 4), width: Math.floor(width / 2), height: Math.floor(height / 2) };
  const made = await page.request.post("/api/image-edits", { data: { clientId: crypto.randomUUID(), sourceResultId: source, frame } });
  expect(made.status()).toBe(201);
  const { result } = (await made.json()) as { result: { id: string; generationId: string } };
  await expect.poll(async () => ((await (await page.request.get(`/api/results/${result.id}`)).json()) as { status: string }).status).toBe("ready");
  // Подробности правки (её исходная и кадр) приходят с опозданием: просмотр по ссылке уже открыт.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/generations/${result.generationId}`, async (route) => {
    await held;
    await route.continue();
  });

  await page.goto(`/r/${result.id}`);
  await expect(page.getByTestId("viewer-crop-details")).toBeVisible();
  // Пока подробностей нет, «Редактировать» не предлагается: открыть сейчас — значит править саму правку.
  await expect(page.getByTestId("viewer-edit")).toHaveCount(0);
  release();
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  const sent = await catchSave(page, source);
  await editor.getByTestId("adjust-exposure").fill("30");
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ sourceResultId: source, frame });
});

test("правка: подробности не загрузились — «Редактировать» не открывает её как новую картинку; «Повторить» у подробностей — и правка продолжается с исходной", async ({ page }) => {
  const source = await readyImage(page, "lr-details-failed");
  const { width, height } = (await (await page.request.get(`/api/results/${source}`)).json()) as { width: number; height: number };
  const frame = { left: Math.floor(width / 4), top: Math.floor(height / 4), width: Math.floor(width / 2), height: Math.floor(height / 2) };
  const made = await page.request.post("/api/image-edits", { data: { clientId: crypto.randomUUID(), sourceResultId: source, frame } });
  expect(made.status()).toBe(201);
  const { result } = (await made.json()) as { result: { id: string; generationId: string } };
  await expect.poll(async () => ((await (await page.request.get(`/api/results/${result.id}`)).json()) as { status: string }).status).toBe("ready");
  const details = `**/api/generations/${result.generationId}`;
  await page.route(details, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable", message: "Сервер занят" }) }));

  await page.goto(`/r/${result.id}`);
  const failed = page.getByTestId("viewer").getByText("Не загрузились");
  await expect(failed).toBeVisible();
  await expect(page.getByTestId("viewer-edit")).toHaveCount(0);

  await page.unroute(details);
  await page.getByTestId("viewer").getByRole("button", { name: "Повторить" }).click();
  await expect(failed).toBeHidden();
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  const sent = await catchSave(page, source);
  await editor.getByTestId("adjust-exposure").fill("30");
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  expect(sent[0]).toMatchObject({ sourceResultId: source, frame });
});

test("редактор открыт, а просмотр ушёл к другой работе («Открыть» у прошлой правки): возврат назад не открывает редактор сам", async ({ page }) => {
  const source = await readyImage(page, "lr-away");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const editor = page.getByTestId("image-editor");
  await page.getByTestId("viewer-edit").click();
  await editor.getByTestId("adjust-exposure").fill("30");
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  const open = page.locator(".yk-toast").getByRole("button", { name: "Открыть" });
  await expect(open).toBeVisible();

  // Уведомление живёт 6 с, а под нагрузкой редактор открывается дольше — мышь держит уведомление (пауза при наведении),
  // редактор открывается с клавиатуры, чтобы мышь не уходила.
  await open.hover();
  await page.getByTestId("viewer-edit").press("Enter");
  await expect(editor).toBeVisible();
  await open.click();
  await expect(page).not.toHaveURL(new RegExp(`/r/${source}`));
  await expect(editor).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/r/${source}`));
  await expect(page.getByTestId("viewer-image")).toBeVisible();
  await expect(editor).toBeHidden();
});

test("компьютер: закрыть редактор с несохранённой правкой — «Выбросить правку?»; без изменений — сразу", async ({ page }) => {
  const source = await readyImage(page, "lr-discard");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const editor = page.getByTestId("image-editor");
  const question = page.getByRole("dialog", { name: "Выбросить правку?" });

  // Без изменений — крестик, «Отмена» и Escape закрывают без вопроса.
  for (const close of [() => editor.getByTestId("editor-close").click(), () => editor.getByTestId("editor-cancel").click(), () => page.keyboard.press("Escape")]) {
    await page.getByTestId("viewer-edit").click();
    await expect(editor).toBeVisible();
    await close();
    await expect(editor).toBeHidden();
    await expect(question).toBeHidden();
  }

  // Ползунок сдвинули и вернули — изменений нет.
  await page.getByTestId("viewer-edit").click();
  const exposure = editor.getByTestId("adjust-exposure");
  await exposure.fill("30");
  await exposure.fill("0");
  await editor.getByTestId("editor-close").click();
  await expect(editor).toBeHidden();

  // С изменением: крестик, «Отмена», Escape — вопрос; «Остаться» (и Escape в вопросе) — правка на месте.
  await page.getByTestId("viewer-edit").click();
  await exposure.fill("30");
  await editor.getByTestId("editor-close").click();
  await expect(question).toBeVisible();
  await expect(question.getByTestId("editor-discard-stay")).toBeFocused();
  await animationsSettled(page);
  await shoot(page, "editor-discard-desktop");
  await question.getByTestId("editor-discard-stay").click();
  await expect(question).toBeHidden();
  await expect(exposure).toHaveValue("30");
  await editor.getByTestId("editor-cancel").click();
  await expect(question).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await expect(editor).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await question.getByTestId("editor-discard").click();
  await expect(editor).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}$`));
});

test("«Открыть» в «Сохранено в ленте», пока правится другая картинка с изменениями, — сначала «Выбросить правку?»", async ({ page }) => {
  const source = await readyImage(page, "lr-open-ask");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  const editor = page.getByTestId("image-editor");
  await page.getByTestId("viewer-edit").click();
  await editor.getByTestId("adjust-exposure").fill("30");
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  const open = page.locator(".yk-toast").getByRole("button", { name: "Открыть" });
  await expect(open).toBeVisible();

  // Мышь держит уведомление (пауза при наведении), редактор открывается с клавиатуры.
  await open.hover();
  await page.getByTestId("viewer-edit").press("Enter");
  await expect(editor).toBeVisible();
  await editor.getByTestId("adjust-contrast").fill("20");
  await open.click();
  const question = page.getByRole("dialog", { name: "Выбросить правку?" });
  await expect(question).toBeVisible();
  await question.getByTestId("editor-discard-stay").click();
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId("adjust-contrast")).toHaveValue("20");
  await expect(page).toHaveURL(new RegExp(`/r/${source}`));

  // Уведомление закрылось вместе с ответом. Сохранили эту правку — новое уведомление; снова правим и жмём «Открыть».
  await editor.getByTestId("editor-save").click();
  await expect(editor).toBeHidden();
  await expect(open).toBeVisible();
  await open.hover();
  await page.getByTestId("viewer-edit").press("Enter");
  await editor.getByTestId("adjust-contrast").fill("40");
  await open.click();
  await question.getByTestId("editor-discard").click();
  await expect(page).not.toHaveURL(new RegExp(`/r/${source}`));
  await expect(editor).toBeHidden();
});

test("телефон: «Назад» во время «Сохранить» не закрывает редактор — ошибка и правка на месте; без сохранения «Назад» закрывает только редактор @phone-only @phone", async ({ page }) => {
  const source = await readyImage(page, "lr-back");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/image-edits", async (route: Route) => {
    await answered;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable", message: "Сервер занят. Попробуйте ещё раз" }) });
  });
  const back = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => setTimeout(resolve, 100), { once: true });
          history.back();
        }),
    );

  await page.getByTestId("viewer-more").tap();
  await page.getByRole("button", { name: "Редактировать" }).tap();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await animationsSettled(page);
  const exposure = editor.getByTestId("adjust-exposure");
  await exposure.fill("45");
  const saving = page.waitForRequest("**/api/image-edits");
  await editor.getByTestId("editor-save").tap();
  await saving;

  await back();
  await expect(editor).toBeVisible();
  answer();
  await expect(editor.getByTestId("editor-error")).toContainText("Сервер занят");
  await expect(exposure).toHaveValue("45");

  // Правка не сохранилась: «Назад» спрашивает «Выбросить правку?»; второе «Назад» — остаться; «Выбросить» — закрыть.
  const question = page.getByRole("dialog", { name: "Выбросить правку?" });
  await back();
  await expect(question).toBeVisible();
  await expect(editor).toBeVisible();
  await back();
  await expect(question).toBeHidden();
  await expect(exposure).toHaveValue("45");
  await back();
  await page.getByTestId("editor-discard").tap();
  await expect(editor).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
});

test("окно сузили до телефонного вида и расширили обратно: редактор не открывается заново — правка и кадр на месте", async ({ page }) => {
  const source = await readyImage(page, "lr-resize");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await editor.getByTestId("adjust-exposure").fill("30");
  await editor.getByTestId("editor-tool-crop").click();
  await editor.getByRole("button", { name: "16:9" }).click();
  const url = page.url();

  await page.setViewportSize({ width: 650, height: 800 });
  await expect(editor).toHaveClass(/lr--phone/);
  await expect(editor.getByTestId("editor-save")).toBeEnabled();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(editor).not.toHaveClass(/lr--phone/);
  expect(page.url()).toBe(url);
  const sent = await catchSave(page, source);
  await editor.getByTestId("editor-save").click();
  await expect.poll(() => sent.length).toBe(1);
  const frame = sent[0]!.frame as { width: number; height: number } | undefined;
  expect(frame && frame.width / frame.height).toBeCloseTo(16 / 9, 1);
  expect(sent[0]).toMatchObject({ recipe: { global: { exposure: 30 } } });
});

test("компьютер: «Назад» браузера во время «Сохранить» не закрывает редактор — ошибка и правка на месте; без сохранения «Назад» закрывает только редактор", async ({ page }) => {
  const source = await readyImage(page, "lr-back-desk");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/image-edits", async (route: Route) => {
    await answered;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable", message: "Сервер занят. Попробуйте ещё раз" }) });
  });
  const back = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.addEventListener("popstate", () => setTimeout(resolve, 100), { once: true });
          history.back();
        }),
    );

  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  const exposure = editor.getByTestId("adjust-exposure");
  await exposure.fill("45");
  const saving = page.waitForRequest("**/api/image-edits");
  await editor.getByTestId("editor-save").click();
  await saving;

  await back();
  await expect(editor).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}`));
  // Вторая «Назад», пока ответа нет, — тоже не закрывает: запись истории положена заново.
  await back();
  await expect(editor).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}`));
  answer();
  await expect(editor.getByTestId("editor-error")).toContainText("Сервер занят");
  await expect(exposure).toHaveValue("45");

  // Правка не сохранилась: «Назад» спрашивает «Выбросить правку?», «Выбросить» закрывает только редактор.
  await back();
  await expect(page.getByRole("dialog", { name: "Выбросить правку?" })).toBeVisible();
  await page.getByTestId("editor-discard").click();
  await expect(editor).toBeHidden();
  await expect(page.getByTestId("viewer")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/r/${source}`));
});

test("смена вида: открытый инструмент и фокус остаются; Tab не уходит под редактор", async ({ page }) => {
  const source = await readyImage(page, "lr-view");
  await page.goto(`/r/${source}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();

  // Tab и Shift+Tab ходят по кругу в редакторе: ни к кнопкам просмотра за ним («Удалить» и другие), ни к меню страницы.
  await expectTabCycle(page, editor, "редакторе");

  // «Кадр» с фокусом на рамке: после смены вида — тот же инструмент, стрелки двигают рамку.
  await editor.getByTestId("editor-tool-crop").click();
  await editor.getByRole("button", { name: "16:9" }).click();
  const box = editor.getByTestId("crop-box");
  await box.focus();
  await page.setViewportSize({ width: 650, height: 800 });
  await expect(editor).toHaveClass(/lr--phone/);
  await expect(editor.getByTestId("sheet-crop")).toBeVisible();
  await expect(box).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(editor.getByTestId("editor-tool-crop")).toHaveAttribute("aria-selected", "true");
  await expect(box).toBeFocused();
  const at = (await box.boundingBox())!;
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await box.boundingBox())!.y).toBeGreaterThan(at.y);
});
