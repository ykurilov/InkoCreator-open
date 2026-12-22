import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIntent, HOVER_INTENT_MS, TOUCH_PRESS_MS } from "@/lib/intent";

// «Намерение» открыть работу или раздел: наведение мыши, фокус, касание. Мышь, пролетевшая над лентой, ничего не грузит;
// остановилась на карточке — грузит; нажатие мышью — сразу; касание — только настоящее нажатие, а не начало прокрутки.

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("наведение", () => {
  it("держится дольше паузы — действие выполняется один раз", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS - 1);
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(action).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("мышь пролетела над карточкой и ушла — ничего не грузится", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS - 10);
    intent.leave();
    vi.advanceTimersByTime(1_000);
    expect(action).not.toHaveBeenCalled();
  });

  it("медленный проход по сетке: на каждой карточке почти до порога — ни одной загрузки", () => {
    const actions = Array.from({ length: 24 }, () => vi.fn());
    const intents = actions.map((action) => createIntent(action));
    for (const intent of intents) {
      intent.hover();
      vi.advanceTimersByTime(HOVER_INTENT_MS * 0.6);
      intent.leave();
    }
    vi.advanceTimersByTime(5_000);
    for (const action of actions) expect(action).not.toHaveBeenCalled();
  });

  it("порог не меньше 150 мс: обычное движение мыши по сетке его не набирает", () => {
    expect(HOVER_INTENT_MS).toBeGreaterThanOrEqual(150);
  });

  it("повторное наведение (и фокус после нажатия мышью) не удваивает ожидание и не запускает действие дважды", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.hover();
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("после ухода и нового наведения — снова", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    intent.leave();
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("запрет (экономия трафика, медленная сеть): наведение ничего не запускает", () => {
    const action = vi.fn();
    const intent = createIntent(action, { speculative: () => false });
    intent.hover();
    vi.advanceTimersByTime(5_000);
    expect(action).not.toHaveBeenCalled();
  });
});

describe("нажатие мышью", () => {
  it("сразу, без паузы, и отменяет ожидание наведения", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.hover();
    intent.now();
    expect(action).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("работает и при запрете наведения: человек уже открывает работу", () => {
    const action = vi.fn();
    createIntent(action, { speculative: () => false }).now();
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe("касание", () => {
  it("быстрый тап (отпустили раньше паузы) — действие сразу при отпускании", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.press();
    vi.advanceTimersByTime(TOUCH_PRESS_MS / 2);
    expect(action).not.toHaveBeenCalled();
    intent.release();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("палец держат дольше паузы и не двигают — действие до отпускания, один раз", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.press();
    vi.advanceTimersByTime(TOUCH_PRESS_MS);
    expect(action).toHaveBeenCalledTimes(1);
    intent.release();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("палец поехал (прокрутка) — ничего не грузится, и отпускание после прокрутки тоже", () => {
    const action = vi.fn();
    const intent = createIntent(action);
    intent.press();
    vi.advanceTimersByTime(TOUCH_PRESS_MS / 2);
    intent.leave();
    vi.advanceTimersByTime(1_000);
    intent.release();
    expect(action).not.toHaveBeenCalled();
  });

  it("прокрутка длинной ленты пальцем: пятьдесят касаний без тапа — ни одного запуска", () => {
    const action = vi.fn();
    for (let swipe = 0; swipe < 50; swipe++) {
      const intent = createIntent(action);
      intent.press();
      vi.advanceTimersByTime(TOUCH_PRESS_MS / 3);
      intent.leave();
    }
    vi.advanceTimersByTime(5_000);
    expect(action).not.toHaveBeenCalled();
  });

  it("запрет: касание ничего не запускает ни по паузе, ни при отпускании", () => {
    const action = vi.fn();
    const intent = createIntent(action, { speculative: () => false });
    intent.press();
    vi.advanceTimersByTime(TOUCH_PRESS_MS * 2);
    intent.release();
    expect(action).not.toHaveBeenCalled();
  });
});

describe("отмена начатого", () => {
  it("мышь ушла, пока загрузка идёт, — её отменяют; повторно не отменяют", () => {
    const cancel = vi.fn();
    const intent = createIntent(() => cancel);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    expect(cancel).not.toHaveBeenCalled();
    intent.leave();
    intent.leave();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("нажали — загрузку не отменяют, даже когда мышь потом ушла (просмотр открылся поверх)", () => {
    const cancel = vi.fn();
    const intent = createIntent(() => cancel);
    intent.hover();
    vi.advanceTimersByTime(HOVER_INTENT_MS);
    intent.now();
    intent.leave();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("палец поехал после паузы, загрузка уже идёт — её отменяют", () => {
    const cancel = vi.fn();
    const intent = createIntent(() => cancel);
    intent.press();
    vi.advanceTimersByTime(TOUCH_PRESS_MS);
    intent.leave();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
