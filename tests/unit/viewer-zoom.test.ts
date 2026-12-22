import { describe, expect, it } from "vitest";
import {
  IDENTITY,
  MAX_SCALE,
  clampView,
  doubleTapView,
  isDoubleTap,
  isTap,
  isZoomed,
  panView,
  pinchView,
} from "@/features/viewer/zoom";

// Жесты просмотра на телефоне: увеличение двумя пальцами, сдвиг, двойное касание, касание и листание.

const stage = { width: 390, height: 844 };
const frame = { width: 390, height: 390 };

describe("увеличение двумя пальцами", () => {
  it("пальцы разошлись вдвое — масштаб вдвое, точка между пальцами остаётся под ними", () => {
    const view = pinchView(IDENTITY, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -100, y: 0 }, { x: 100, y: 0 }]);
    expect(view).toEqual({ scale: 2, x: 0, y: 0 });

    // Пальцы над точкой (100, 50) кадра: после масштаба она на экране там же.
    const offCenter = pinchView(IDENTITY, [{ x: 90, y: 50 }, { x: 110, y: 50 }], [{ x: 80, y: 50 }, { x: 120, y: 50 }]);
    expect(offCenter.scale).toBe(2);
    expect(offCenter.x + offCenter.scale * 100).toBeCloseTo(100);
    expect(offCenter.y + offCenter.scale * 50).toBeCloseTo(50);
  });

  it("не меньше обычного и не больше предела", () => {
    expect(pinchView(IDENTITY, [{ x: -100, y: 0 }, { x: 100, y: 0 }], [{ x: -10, y: 0 }, { x: 10, y: 0 }]).scale).toBe(1);
    expect(pinchView(IDENTITY, [{ x: -1, y: 0 }, { x: 1, y: 0 }], [{ x: -200, y: 0 }, { x: 200, y: 0 }]).scale).toBe(MAX_SCALE);
  });

  it("продолжение жеста от уже увеличенного вида", () => {
    const view = pinchView({ scale: 2, x: 0, y: 0 }, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -75, y: 0 }, { x: 75, y: 0 }]);
    expect(view.scale).toBe(3);
  });
});

describe("границы сдвига", () => {
  it("увеличенный кадр не отходит от краёв сцены", () => {
    // Кадр 390 × 2 = 780: по ширине можно сдвинуть на (780 − 390) / 2 = 195; по высоте 780 < 844 — по центру.
    expect(clampView({ scale: 2, x: 500, y: 300 }, frame, stage)).toEqual({ scale: 2, x: 195, y: 0 });
    expect(clampView({ scale: 2, x: -500, y: -300 }, frame, stage)).toEqual({ scale: 2, x: -195, y: 0 });
  });

  it("обычный масштаб — всегда на месте", () => {
    expect(clampView({ scale: 1, x: 40, y: -40 }, frame, stage)).toEqual(IDENTITY);
    expect(clampView({ scale: 0.5, x: 0, y: 0 }, frame, stage)).toEqual(IDENTITY);
  });

  it("один палец двигает увеличенную картинку", () => {
    expect(panView({ scale: 2, x: 10, y: 0 }, 30, -5)).toEqual({ scale: 2, x: 40, y: -5 });
  });
});

describe("двойное касание", () => {
  it("увеличивает вокруг точки касания и возвращает обратно", () => {
    const zoomed = doubleTapView(IDENTITY, { x: 60, y: -20 });
    expect(isZoomed(zoomed)).toBe(true);
    expect(zoomed.x + zoomed.scale * 60).toBeCloseTo(60);
    expect(zoomed.y + zoomed.scale * -20).toBeCloseTo(-20);
    expect(doubleTapView(zoomed, { x: 0, y: 0 })).toEqual(IDENTITY);
  });

  it("второе касание рядом и вскоре — двойное; далеко или поздно — нет", () => {
    const first = { at: { x: 0, y: 0 }, time: 1000 };
    expect(isDoubleTap(first, { x: 10, y: 10 }, 1200)).toBe(true);
    expect(isDoubleTap(first, { x: 10, y: 10 }, 1400)).toBe(false);
    expect(isDoubleTap(first, { x: 120, y: 0 }, 1100)).toBe(false);
    expect(isDoubleTap(null, { x: 0, y: 0 }, 1100)).toBe(false);
  });
});

describe("касание одним пальцем", () => {
  it("короткое и на месте — касание; долгое или сдвинутое — нет (сдвиг вбок — листание, его ведёт лента)", () => {
    expect(isTap(3, -4, 120)).toBe(true);
    expect(isTap(3, -4, 800)).toBe(false);
    expect(isTap(30, 0, 120)).toBe(false);
  });
});
