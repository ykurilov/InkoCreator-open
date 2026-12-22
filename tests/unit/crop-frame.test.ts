import { describe, expect, it } from "vitest";
import { CROP_MIN_SIDE, aspectRatioOf, clampCropFrame, isSmallCrop, isWholeImage } from "@shared/crop";
import { initialFrame, moveFrame, pixelFrame, resizeFrame, withAspect, type CropHandle } from "@/features/viewer/crop-frame";

// Кадрирование (specs/016-image-crop): правила кадра для экрана и сервера и логика рамки в просмотре.
// Рамка живёт в пикселях оригинала; экран лишь переводит движение пальца или мыши в них.

const IMAGE = { width: 1200, height: 800 };
const inside = (f: { left: number; top: number; width: number; height: number }, image = IMAGE) =>
  f.left >= 0 && f.top >= 0 && f.left + f.width <= image.width + 1e-9 && f.top + f.height <= image.height + 1e-9;
const ratio = (f: { width: number; height: number }) => f.width / f.height;

describe("кадр в целых пикселях", () => {
  it("округляет края и срезает выходящее за картинку", () => {
    expect(clampCropFrame({ left: 10.4, top: 20.6, width: 100.2, height: 50 }, IMAGE)).toEqual({ left: 10, top: 21, width: 101, height: 50 });
    expect(clampCropFrame({ left: -30, top: 700, width: 200, height: 300 }, IMAGE)).toEqual({ left: 0, top: 700, width: 170, height: 100 });
  });

  it("слишком мелкий или мимо картинки — null", () => {
    expect(clampCropFrame({ left: 0, top: 0, width: CROP_MIN_SIDE - 1, height: 100 }, IMAGE)).toBeNull();
    expect(clampCropFrame({ left: 1300, top: 0, width: 100, height: 100 }, IMAGE)).toBeNull();
    expect(clampCropFrame({ left: 0, top: 0, width: Number.NaN, height: 100 }, IMAGE)).toBeNull();
  });

  it("вся картинка и мелкий кадр узнаются", () => {
    expect(isWholeImage({ left: 0, top: 0, ...IMAGE }, IMAGE)).toBe(true);
    expect(isWholeImage({ left: 1, top: 0, width: 1199, height: 800 }, IMAGE)).toBe(false);
    expect(isSmallCrop({ width: 1023, height: 600 })).toBe(true);
    expect(isSmallCrop({ width: 600, height: 1024 })).toBe(false);
  });

  it("пропорции: свободно — null, как у картинки — её, привычные — числом", () => {
    expect(aspectRatioOf("free", IMAGE)).toBeNull();
    expect(aspectRatioOf("original", IMAGE)).toBeCloseTo(1.5);
    expect(aspectRatioOf("9:16", IMAGE)).toBeCloseTo(9 / 16);
  });
});

describe("рамка: начало и сдвиг", () => {
  it("свободно — вся картинка; с пропорциями — самая большая по центру", () => {
    expect(initialFrame(IMAGE, null)).toEqual({ left: 0, top: 0, width: 1200, height: 800 });
    expect(initialFrame(IMAGE, 1)).toEqual({ left: 200, top: 0, width: 800, height: 800 });
  });

  it("сдвиг не выводит рамку за картинку и не меняет размер", () => {
    const start = { left: 100, top: 100, width: 400, height: 300 };
    expect(moveFrame(start, 50, -20, IMAGE)).toEqual({ left: 150, top: 80, width: 400, height: 300 });
    expect(moveFrame(start, 5000, 5000, IMAGE)).toEqual({ left: 800, top: 500, width: 400, height: 300 });
    expect(moveFrame(start, -5000, -5000, IMAGE)).toEqual({ left: 0, top: 0, width: 400, height: 300 });
  });
});

describe("рамка: тянуть угол или край", () => {
  const start = { left: 300, top: 200, width: 400, height: 300 };

  it("свободно: край двигает только себя, противоположный стоит", () => {
    expect(resizeFrame(start, "e", 100, 999, null, IMAGE)).toEqual({ left: 300, top: 200, width: 500, height: 300 });
    expect(resizeFrame(start, "n", 999, -50, null, IMAGE)).toEqual({ left: 300, top: 150, width: 400, height: 350 });
    expect(resizeFrame(start, "nw", -100, -100, null, IMAGE)).toEqual({ left: 200, top: 100, width: 500, height: 400 });
  });

  it("свободно: за картинку не выходит и не мельче минимума", () => {
    expect(resizeFrame(start, "se", 5000, 5000, null, IMAGE)).toEqual({ left: 300, top: 200, width: 900, height: 600 });
    const tiny = resizeFrame(start, "w", 5000, 0, null, IMAGE);
    expect(tiny).toEqual({ left: 700 - CROP_MIN_SIDE, top: 200, width: CROP_MIN_SIDE, height: 300 });
  });

  it.each<CropHandle>(["n", "s", "e", "w", "ne", "nw", "se", "sw"])("с пропорциями 4:5 ручка %s держит пропорции и остаётся в картинке", (handle) => {
    const square = { left: 400, top: 200, width: 320, height: 400 };
    for (const [dx, dy] of [
      [60, 40],
      [-90, -10],
      [3000, 3000],
      [-3000, -3000],
    ] as const) {
      const next = resizeFrame(square, handle, dx, dy, 4 / 5, IMAGE);
      expect(ratio(next)).toBeCloseTo(4 / 5, 6);
      expect(inside(next)).toBe(true);
      expect(Math.min(next.width, next.height)).toBeGreaterThanOrEqual(CROP_MIN_SIDE - 1e-9);
    }
  });

  it("с пропорциями угол держит противоположный угол на месте", () => {
    const next = resizeFrame({ left: 400, top: 200, width: 320, height: 400 }, "se", 80, 0, 4 / 5, IMAGE);
    expect(next).toMatchObject({ left: 400, top: 200, width: 400, height: 500 });
    const back = resizeFrame({ left: 400, top: 200, width: 320, height: 400 }, "nw", -80, 0, 4 / 5, IMAGE);
    expect(back.left + back.width).toBeCloseTo(720);
    expect(back.top + back.height).toBeCloseTo(600);
  });
});

describe("рамка: смена пропорций", () => {
  it("центр на месте, рамка внутри картинки, пропорции новые", () => {
    const start = { left: 100, top: 100, width: 600, height: 400 };
    const next = withAspect(start, 9 / 16, IMAGE);
    expect(ratio(next)).toBeCloseTo(9 / 16, 6);
    expect(inside(next)).toBe(true);
    expect(next.left + next.width / 2).toBeCloseTo(400);
  });

  it("у края — сдвигается внутрь; свободно — без изменений", () => {
    const edge = withAspect({ left: 1000, top: 0, width: 200, height: 800 }, 16 / 9, IMAGE);
    expect(inside(edge)).toBe(true);
    expect(ratio(edge)).toBeCloseTo(16 / 9, 6);
    const same = { left: 1, top: 2, width: 300, height: 400 };
    expect(withAspect(same, null, IMAGE)).toEqual(same);
  });
});

describe("кадр рамки в целых пикселях", () => {
  it("сдвиг рамки не меняет размер кадра", () => {
    const start = { left: 10.4, top: 20.4, width: 88.6, height: 88.6 };
    const sizes = [0, 0.2, 0.5, 0.7, 13.37].map((shift) => {
      const frame = pixelFrame(moveFrame(start, shift, shift, IMAGE), IMAGE)!;
      expect(inside(frame)).toBe(true);
      return [frame.width, frame.height];
    });
    expect(new Set(sizes.map(String)).size).toBe(1);
  });

  it("рамка у края остаётся внутри, мельче предела — null", () => {
    expect(pixelFrame({ left: 1100.6, top: 700.6, width: 99.4, height: 99.4 }, IMAGE)).toEqual({ left: 1101, top: 701, width: 99, height: 99 });
    expect(pixelFrame({ left: 0, top: 0, width: CROP_MIN_SIDE - 1, height: 100 }, IMAGE)).toBeNull();
  });
});
