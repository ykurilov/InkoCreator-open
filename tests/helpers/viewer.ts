import { expect, type Locator, type Page } from "@playwright/test";

// Проверки раскладки просмотра: главное доступно без прокрутки, цели касания крупные и не вплотную.

/** Главные действия просмотра картинки: их имена (подпись или подсказка). */
export const VIEWER_MAIN_ACTIONS = ["Повторить", "Скачать", "Как первый кадр", "Как последний кадр", "В избранное", "Удалить", "Закрыть"];
/** Телефон: поверх работы — «Закрыть», «Подробнее» и нижний ряд; остальные действия — в шторке. */
export const PHONE_VIEWER_ACTIONS = ["Закрыть", "Подробнее", "Скачать", "Поделиться", "В избранное", "Повторить", "Ещё"];

// У «Скачать» на кнопке может стоять формат файла: «Скачать WEBP», «Скачать PNG».
const actionOf = (viewer: Locator, name: string) =>
  name === "Скачать" ? viewer.getByRole("link", { name: /^Скачать( [A-Z]+)?$/ }) : viewer.getByRole("button", { name, exact: true });

/**
 * Дождаться конца анимаций страницы (выполняется в браузере). Отменённая анимация отклоняет `finished` с AbortError, а на
 * её месте обычно сразу встаёт новая (переход перенацелили): такую ошибку пережить и проверить снова. Бесконечные не ждём.
 */
export async function waitForAnimations() {
  for (let round = 0; round < 20; round++) {
    const running = document
      .getAnimations()
      .filter((animation) => (animation.playState === "running" || animation.pending) && animation.effect?.getComputedTiming().endTime !== Infinity);
    if (running.length === 0) return;
    await Promise.allSettled(running.map((animation) => animation.finished));
  }
}

/** Шторка выезжает с анимацией: мерить и нажимать — когда она встала на место. */
export const animationsSettled = (page: Page) => page.evaluate(waitForAnimations);

/** Центр элемента в пределах экрана, и нажатие туда попадает в него, а не в то, что сверху. */
export async function expectReachable(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  const viewport = page.viewportSize()!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  expect(y, "центр по высоте в пределах экрана").toBeGreaterThanOrEqual(0);
  expect(y, "центр по высоте в пределах экрана").toBeLessThanOrEqual(viewport.height);
  const hit = await target.evaluate((element, [px, py]) => element.contains(document.elementFromPoint(px!, py!)), [x, y]);
  expect(hit, "нажатие попадает в сам элемент").toBe(true);
}

/** Все главные действия и «Закрыть» видны и нажимаются сразу, без прокрутки просмотра. */
export async function expectMainActionsReachable(page: Page, viewer: Locator, names = VIEWER_MAIN_ACTIONS) {
  for (const name of names) await expectReachable(page, actionOf(viewer, name));
}

type Box = { name: string; x: number; y: number; width: number; height: number };

/** Кнопки просмотра не меньше 44×44, соседние — не ближе 8 px. */
export async function expectTouchTargets(viewer: Locator) {
  // Просмотр открывается с анимацией: мерить — когда она закончилась, иначе кнопки чуть меньше настоящих.
  await viewer.page().evaluate(waitForAnimations);
  const boxes: Box[] = await viewer.locator("button:visible, a.yk-button:visible").evaluateAll((elements) =>
    elements
      // Кнопки только для экранного диктора (обрезаны в точку) — не цели касания.
      .filter((element) => getComputedStyle(element).clipPath !== "inset(50%)")
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const name = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? element.className;
        return { name, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }),
  );
  const small = boxes.filter((box) => box.width < 44 || box.height < 44).map((box) => `${box.name} ${box.width}×${box.height}`);
  expect(small, "кнопки меньше 44 px").toEqual([]);
  const tight: string[] = [];
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
      const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
      // Соседи по ряду или по столбцу: зазор по другой оси отрицательный (полосы пересекаются).
      const gap = Math.max(gapX, gapY);
      if (gap < 7.5) tight.push(`${a.name} ↔ ${b.name}: ${gap.toFixed(1)} px`);
    }
  }
  expect(tight, "кнопки ближе 8 px").toEqual([]);
}

/**
 * Tab и Shift+Tab в окне ходят по кругу его элементов: фокус ни разу не уходит за окно и не встаёт на само окно, с последнего
 * элемента Tab ведёт на первый, с первого Shift+Tab — на последний.
 */
export async function expectTabCycle(page: Page, root: Locator, label: string) {
  // Метка элемента с фокусом: номер по первому появлению; за окном или на самом окне — описание, тест его покажет.
  const step = async (key: string) => {
    await page.keyboard.press(key);
    return root.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      if (!active || !el.contains(active)) return `за окном: ${active?.getAttribute("aria-label") ?? active?.textContent?.trim() ?? "ничего"}`;
      if (active === el) return "само окно";
      active.dataset.e2eFocus ??= String(document.querySelectorAll("[data-e2e-focus]").length);
      return active.dataset.e2eFocus;
    });
  };
  // Вперёд — до возврата к первому и ещё круг: так видно, что круг повторяется.
  const forward = [await step("Tab")];
  expect(forward[0], `Tab в ${label}`).toMatch(/^\d+$/);
  let period = 0;
  while (forward.length < 80 && (period === 0 || forward.length < period * 2)) {
    const at = await step("Tab");
    expect(at, `Tab в ${label}`).toMatch(/^\d+$/);
    if (period === 0 && at === forward[0]) period = forward.length;
    forward.push(at);
  }
  expect(period, `Tab в ${label} не вернулся к началу`).toBeGreaterThan(1);
  const cycle = forward.slice(0, period);
  expect(forward, `Tab в ${label} ходит не по кругу`).toEqual(forward.map((_, i) => cycle[i % period]));
  // Shift+Tab — тот же круг в обратную сторону, целиком.
  let position = (forward.length - 1) % period;
  for (let i = 0; i < period; i++) {
    position = (position - 1 + period) % period;
    expect(await step("Shift+Tab"), `Shift+Tab в ${label}`).toBe(cycle[position]);
  }
  // Явно через край: первый и последний по порядку в окне.
  const [first, last] = await root.evaluate((el) => {
    const marked = Array.from(el.querySelectorAll<HTMLElement>("[data-e2e-focus]"));
    return [marked[0]!.dataset.e2eFocus!, marked.at(-1)!.dataset.e2eFocus!];
  });
  await root.locator(`[data-e2e-focus="${first}"]`).focus();
  expect(await step("Shift+Tab"), `Shift+Tab с первого элемента в ${label}`).toBe(last);
  expect(await step("Tab"), `Tab с последнего элемента в ${label}`).toBe(first);
  // Крайний элемент выключили, пока на нём был фокус (кнопку закрыли на время отправки): фокус упал на страницу,
  // а Tab и Shift+Tab всё равно ведут в окно, а не к кнопкам браузера за краем страницы.
  const dropFocusFrom = async (mark: string) => {
    await root.locator(`[data-e2e-focus="${mark}"]`).evaluate((el) => {
      (el as HTMLElement).focus();
      el.setAttribute("inert", "");
    });
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body), `фокус с выключенного элемента в ${label} — на странице`).toBe(true);
  };
  const restore = (mark: string) => root.locator(`[data-e2e-focus="${mark}"]`).evaluate((el) => el.removeAttribute("inert"));
  await dropFocusFrom(last);
  expect(await step("Tab"), `Tab со страницы после выключенного последнего в ${label}`).toBe(first);
  await restore(last);
  await dropFocusFrom(first);
  expect(await step("Shift+Tab"), `Shift+Tab со страницы после выключенного первого в ${label}`).toBe(last);
  await restore(first);
}
