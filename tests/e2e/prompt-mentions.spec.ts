import { readFileSync } from "node:fs";
import sharp from "sharp";
import { expect, test, type Page } from "@playwright/test";

// Ссылки на референсы в промпте: «@» открывает список, выбор — плашка «@Image_N», плашка следует за картинкой,
// ссылка на убранный референс не пускает запуск и удаляется целиком. Перевод под модели — юнит-тесты.

const fixture = (name: string) => readFileSync(new URL(`../fixtures/images/${name}.webp`, import.meta.url));
const webp = (name: string) => ({ name: `${name}.webp`, mimeType: "image/webp", buffer: fixture(name) });

async function signInWithTwoReferences(page: Page, name: string) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${name}-${unique}@test.local`, balance: 100_000 } });
  await page.goto("/");
  await page.getByTestId("reference-input").setInputFiles([webp("apple"), webp("pear")]);
  await expect(page.getByTestId("reference-thumb")).toHaveCount(2);
  await expect(page.getByTestId("reference-upload")).toHaveCount(0);
}

/**
 * Печать в пустое поле. Пока поле пустое, в нём подсказка; первая буква её снимает. Safari, если следующая клавиша
 * приходит в те же миллисекунды (скорость автотеста, не человека), ставит её перед первой буквой — ждём, пока поле
 * станет непустым, и печатаем дальше.
 */
async function typeIntoEmptyPrompt(page: Page, text: string) {
  const prompt = page.getByLabel("Промпт");
  await prompt.click();
  await page.keyboard.type(text.slice(0, 1));
  await expect(prompt).not.toHaveAttribute("data-empty");
  await page.keyboard.type(text.slice(1));
}

test("«@» в промпте: список, плашки, перенумерация, убранный референс блокирует запуск @webkit", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions");
  const prompt = page.getByLabel("Промпт");
  const menu = page.getByTestId("mention-menu");
  const run = page.getByTestId("run-button");
  const chips = prompt.locator(".mention");

  // Набрали «@» — список из двух; стрелка вниз и Enter — плашка второго.
  await typeIntoEmptyPrompt(page, "Груша как @");
  await expect(menu.getByRole("option")).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(chips).toHaveText(["@Image_2"]);

  // Отмена возвращает набранную «@», повтор — плашку.
  // Safari, как и в macOS, отменяет набранное вместе с плашкой одним шагом; повтор возвращает всё.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(chips).toHaveCount(0);
  if (test.info().project.name !== "webkit") await expect(prompt).toHaveText("Груша как @");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(chips).toHaveText(["@Image_2"]);
  await expect(prompt).toHaveText("Груша как @Image_2 ");
  await expect(menu).toBeHidden();

  // Escape закрывает список, «@» остаётся текстом.
  await page.keyboard.type("@");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  // После Escape список снова открывают кнопка «@» и допечатка.
  await page.getByTestId("mention-button").click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await page.keyboard.type("I");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  // Каретка внутри той же «@I» список не открывает: закрытое открывает только ввод.
  await page.keyboard.press("ArrowLeft");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(menu).toBeHidden();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect(prompt).toHaveText("Груша как @Image_2 ");

  // Кнопка «@» — тот же список; выбор мышью.
  await page.keyboard.type("на фоне");
  await page.getByTestId("mention-button").click();
  await menu.getByRole("option", { name: /@Image_1/ }).click();
  await expect(chips).toHaveText(["@Image_2", "@Image_1"]);
  await expect(prompt).toHaveText("Груша как @Image_2 на фоне @Image_1 ");

  // Убрали первый референс: груша стала первой, ссылка на яблоко — пропавшая, запуск закрыт с подсказкой.
  const thumbs = page.getByTestId("reference-thumb");
  await thumbs.first().hover();
  await thumbs.first().getByRole("button", { name: "Убрать референс" }).click();
  await expect(chips).toHaveText(["@Image_1", "@Image_?"]);
  await expect(page.getByTestId("run-blocker")).toContainText("убранный референс");
  await expect(run).toBeDisabled();

  // Пропавшая плашка стирается целиком одним Backspace — запуск снова открыт и уходит с текстом «@Image_1».
  await prompt.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect(chips).toHaveText(["@Image_1"]);
  await expect(run).toBeEnabled();
  const launch = page.waitForRequest((request) => request.url().endsWith("/api/generations") && request.method() === "POST");
  await run.click();
  expect((await launch).postDataJSON().prompt).toMatch(/^Груша как @Image_1 на фоне ?$/);
});

test("телефон: кнопка «@» и касание по строке списка ставят плашку, список в ширину экрана @phone-only @phone", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-phone");
  const prompt = page.getByLabel("Промпт");
  await prompt.tap();
  await page.keyboard.type("Кот");
  await page.getByTestId("mention-button").tap();
  const menu = page.getByTestId("mention-menu");
  await expect(menu.getByRole("option")).toHaveCount(2);
  const box = (await menu.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  await menu.getByRole("option", { name: /@Image_2/ }).tap();
  await expect(prompt.locator(".mention")).toHaveText(["@Image_2"]);
  await expect(prompt).toBeFocused();
});

test("режимы: плашка на картинку из «Изображения» в «Видео» бледная и запуск не держит; без референсов «@» — просто текст", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-modes");
  const prompt = page.getByLabel("Промпт");
  const menu = page.getByTestId("mention-menu");
  const chip = prompt.locator(".mention");
  await typeIntoEmptyPrompt(page, "Груша как @");
  await page.keyboard.press("Enter");
  await expect(chip).toHaveText("@Image_1");

  await page.getByRole("radio", { name: "Видео" }).click();
  await expect(chip).toHaveClass(/mention--off/);
  await expect(page.getByTestId("run-blocker").filter({ hasText: "убранный референс" })).toHaveCount(0);

  // Перезагрузка: черновик из localStorage ведёт себя так же.
  await page.reload();
  await expect(prompt.locator(".mention")).toHaveClass(/mention--off/);

  // Референсов в этом режиме нет: набранная «@» — текст, подсказка — только по кнопке.
  await prompt.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" и @");
  await expect(menu).toBeHidden();
  await page.getByTestId("mention-button").click();
  await expect(menu).toContainText("Сначала добавьте референс");
  await page.keyboard.press("Escape");

  await page.getByRole("radio", { name: "Изображение" }).click();
  await expect(prompt.locator(".mention")).not.toHaveClass(/mention--off/);
});

const pngOf = async (name: string, background: string) => ({
  name: `${name}.png`,
  mimeType: "image/png",
  buffer: await sharp({ create: { width: 320, height: 320, channels: 3, background } }).png().toBuffer(),
});

test("замена референса: плашки переходят на новый; клик по плашке — выбор из списка", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-swap");
  const prompt = page.getByLabel("Промпт");
  const menu = page.getByTestId("mention-menu");
  const chips = prompt.locator(".mention");
  const thumbs = page.getByTestId("reference-thumb");
  await typeIntoEmptyPrompt(page, "Груша как @");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.keyboard.type("на фоне @");
  await page.keyboard.press("Enter");
  await expect(chips).toHaveText(["@Image_2", "@Image_1"]);

  // Убрали оба, добавили новый: он занимает первую по тексту осиротевшую плашку, вторая ждёт следующего.
  for (let n = 0; n < 2; n++) {
    await thumbs.first().hover();
    await thumbs.first().getByRole("button", { name: "Убрать референс" }).click();
  }
  await expect(chips).toHaveText(["@Image_?", "@Image_?"]);
  await page.getByTestId("reference-input").setInputFiles([await pngOf("sky", "#3a6fd8")]);
  await expect(thumbs).toHaveCount(1);
  await expect(chips).toHaveText(["@Image_1", "@Image_?"]);
  await expect(page.getByTestId("run-blocker")).toContainText("убранный референс");
  await page.getByTestId("reference-input").setInputFiles([await pngOf("sea", "#1f9e8a")]);
  await expect(thumbs).toHaveCount(2);
  await expect(chips).toHaveText(["@Image_1", "@Image_2"]);
  await expect(page.getByTestId("run-blocker").filter({ hasText: "убранный референс" })).toHaveCount(0);

  // Клик по плашке — список картинок с миниатюрами; выбор меняет именно эту плашку.
  await chips.nth(1).click();
  await expect(menu.getByRole("option")).toHaveCount(2);
  await expect(menu.locator(".mention-menu__thumb img")).toHaveCount(2);
  await page.emulateMedia({ colorScheme: "light" });
  await page.screenshot({ path: "test-results/mention-swap-menu-light.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/mention-swap-menu-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });
  await menu.getByRole("option", { name: /@Image_1/ }).click();
  await expect(menu).toBeHidden();
  await expect(chips).toHaveText(["@Image_1", "@Image_1"]);
  await expect(prompt).toHaveText("Груша как @Image_1 на фоне @Image_1 ");

  // С клавиатуры: Enter на плашке открывает список, Escape закрывает без перемен; пробел и стрелка — выбор.
  await chips.first().focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(chips).toHaveText(["@Image_1", "@Image_1"]);
  await chips.first().focus();
  await page.keyboard.press(" ");
  await expect(menu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(chips).toHaveText(["@Image_2", "@Image_1"]);

  // Клик мимо закрывает список, ничего не меняя.
  await chips.first().click();
  await expect(menu).toBeVisible();
  await page.getByRole("radio", { name: "Изображение" }).click();
  await expect(menu).toBeHidden();
  await expect(chips).toHaveText(["@Image_2", "@Image_1"]);

  // Красная плашка тоже открывает список: выбор чинит ссылку, запуск снова открыт.
  await thumbs.last().hover();
  await thumbs.last().getByRole("button", { name: "Убрать референс" }).click();
  await expect(chips).toHaveText(["@Image_?", "@Image_1"]);
  await chips.first().click();
  await expect(menu.getByRole("option")).toHaveCount(1);
  await menu.getByRole("option").click();
  await expect(chips).toHaveText(["@Image_1", "@Image_1"]);
  await expect(page.getByTestId("run-blocker").filter({ hasText: "убранный референс" })).toHaveCount(0);

  // В «Видео» картинок нет: вместо тупика — короткая подсказка.
  await page.getByRole("radio", { name: "Видео" }).click();
  await chips.first().click();
  await expect(menu).toContainText("добавьте");
  await expect(menu.getByRole("option")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("телефон: касание по плашке открывает список, касание по строке меняет ссылку @phone-only @phone", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-swap-phone");
  const prompt = page.getByLabel("Промпт");
  const menu = page.getByTestId("mention-menu");
  const chips = prompt.locator(".mention");
  await prompt.tap();
  await page.getByTestId("mention-button").tap();
  await menu.getByRole("option", { name: /@Image_1/ }).tap();
  await expect(chips).toHaveText(["@Image_1"]);
  await chips.first().tap();
  await expect(menu.getByRole("option")).toHaveCount(2);
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: "test-results/mention-swap-menu-phone.png" });
  await menu.getByRole("option", { name: /@Image_2/ }).tap();
  await expect(chips).toHaveText(["@Image_2"]);
});

/** Текст поля, как его видит человек: переводы строк — «\n», плашки — их подписи; последний <br> строку не добавляет. */
const promptText = (page: Page) =>
  page.getByLabel("Промпт").evaluate((root) => {
    const parts = Array.from(root.childNodes).map((node) => (node.nodeName === "BR" ? "\n" : node.textContent ?? ""));
    if (root.lastChild?.nodeName === "BR") parts.pop();
    return parts.join("");
  });

/** Каретка вплотную к плашке — как после нажатия у её края. */
const caretBy = (page: Page, side: "before" | "after") =>
  page.getByLabel("Промпт").evaluate((root, side) => {
    const chip = root.querySelector("[data-ref-id]")!;
    root.focus();
    const range = document.createRange();
    if (side === "before") range.setStartBefore(chip);
    else range.setStartAfter(chip);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, side);

test("переносы у плашки: замена через список их не съедает, Enter ставит один перенос там, где каретка @webkit", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-breaks");
  const prompt = page.getByLabel("Промпт");
  const menu = page.getByTestId("mention-menu");
  await typeIntoEmptyPrompt(page, "Первая строка.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("@");
  await page.keyboard.press("Enter");
  await page.keyboard.type("это персонаж");
  await expect.poll(() => promptText(page)).toBe("Первая строка.\n\n@Image_1 это персонаж");

  // Плашка в начале строки после пустой: выбор другого референса не стирает перенос перед ней.
  await prompt.locator(".mention").click();
  await menu.getByRole("option", { name: /@Image_2/ }).click();
  await expect(menu).toBeHidden();
  await expect.poll(() => promptText(page)).toBe("Первая строка.\n\n@Image_2 это персонаж");

  // Каретка после выбора — за плашкой; Enter там и перед плашкой, с Shift и без, — ровно один перенос на месте каретки.
  await page.keyboard.press("Enter");
  await expect.poll(() => promptText(page)).toBe("Первая строка.\n\n@Image_2\n это персонаж");
  await caretBy(page, "before");
  await page.keyboard.press("Shift+Enter");
  await expect.poll(() => promptText(page)).toBe("Первая строка.\n\n\n@Image_2\n это персонаж");
  await caretBy(page, "after");
  await page.keyboard.press("Shift+Enter");
  await expect.poll(() => promptText(page)).toBe("Первая строка.\n\n\n@Image_2\n\n это персонаж");
});

test("вид плашки: серая с миниатюрой, сидит на строке ровно, копируется как «@Image_N» @webkit @phone", async ({ page }) => {
  await signInWithTwoReferences(page, "mentions-look");
  const prompt = page.getByLabel("Промпт");
  const chips = prompt.locator(".mention");
  await typeIntoEmptyPrompt(page, "Персонаж @");
  await page.keyboard.press("Enter");
  await page.keyboard.type("стоит у окна");
  await page.keyboard.press("Enter");
  await page.keyboard.type("вторая строка");
  await expect(chips).toHaveText(["@Image_1"]);
  await expect(chips.first()).toHaveClass(/mention--ref/);
  await expect(chips.first().locator("img.mention__thumb")).toHaveCount(1);

  // Текст плашки — на базовой линии строки, строка не выше соседней: миниатюра её не раздвигает.
  const geometry = await prompt.evaluate((root) => {
    const rectOf = (word: string) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const at = node.data.indexOf(word);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + word.length);
        return range.getBoundingClientRect();
      }
      throw new Error(`нет «${word}»`);
    };
    return {
      chipText: rectOf("Image_1"),
      before: rectOf("Персонаж"),
      after: rectOf("вторая"),
      lineHeight: parseFloat(getComputedStyle(root).lineHeight),
    };
  });
  expect(Math.abs(geometry.chipText.bottom - geometry.before.bottom)).toBeLessThan(1);
  expect(Math.abs(geometry.after.bottom - geometry.before.bottom - geometry.lineHeight)).toBeLessThan(1);

  // Копирование и вставка всего поля: плашка возвращается плашкой — в буфере «@Image_1», а не «Image_1».
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ControlOrMeta+v");
  await expect(chips).toHaveText(["@Image_1", "@Image_1"]);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(chips).toHaveCount(0);
  await typeIntoEmptyPrompt(page, "Персонаж @");
  await page.keyboard.press("Enter");

  // Рядом — сломанная ссылка: она остаётся красной «@Image_?».
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" и @image_2");
  await page.keyboard.press("Enter");
  const thumbs = page.getByTestId("reference-thumb");
  await thumbs.last().hover();
  await thumbs.last().getByRole("button", { name: "Убрать референс" }).click();
  await expect(chips).toHaveText(["@Image_1", "@Image_?"]);
  await expect(chips.last()).toHaveClass(/mention--missing/);
  await expect(chips.last().locator(".mention__thumb")).toHaveCount(0);
  const project = test.info().project.name;
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.getByTestId("prompt-bar").screenshot({ path: `test-results/mention-look-${project}-${scheme}.png` });
  }
});
