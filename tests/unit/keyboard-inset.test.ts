import { describe, expect, it } from "vitest";
import { keyboardCoveredHeight } from "@/features/feed/useKeyboardInset";

// Окно 844 px, клавиатура 336 px: видимая часть 508 px.
describe("keyboardCoveredHeight — на сколько поднять панель промпта над клавиатурой", () => {
  it("клавиатура закрывает низ страницы, страница не сдвинута — подъём на высоту клавиатуры", () => {
    expect(keyboardCoveredHeight(844, { offsetTop: 0, height: 508 })).toBe(336);
  });

  it("Safari на iPhone прокрутил страницу под клавиатуру — подъём не нужен", () => {
    expect(keyboardCoveredHeight(844, { offsetTop: 336, height: 508 })).toBe(0);
  });

  it("браузер сам укоротил страницу до клавиатуры (Яндекс Браузер на iPhone) — второй подъём не нужен", () => {
    expect(keyboardCoveredHeight(508, { offsetTop: 0, height: 508 })).toBe(0);
  });

  it("Safari прокрутил страницу лишь частично — поднимается только на оставшуюся закрытую часть", () => {
    expect(keyboardCoveredHeight(844, { offsetTop: 200, height: 508 })).toBe(136);
  });

  it("клавиатура закрыта — подъёма нет", () => {
    expect(keyboardCoveredHeight(844, { offsetTop: 0, height: 844 })).toBe(0);
  });
});
