import { describe, expect, it } from "vitest";
import { skyLayoutIsPlausible } from "@server/masks/sky-layout";

// Ровный студийный фон модель неба принимает за небо. Настоящее небо — сверху кадра: внизу его нет или заметно
// меньше, чем вверху, и оно не лежит под предметами.

const W = 100;
const H = 80;
function mask(isSky: (x: number, y: number) => boolean) {
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) data[y * W + x] = isSky(x, y) ? 255 : 0;
  return { data, width: W, height: H };
}
const inCircle = (x: number, y: number) => (x - 50) ** 2 + (y - 40) ** 2 < 25 ** 2;

describe("похоже ли выделение на небо", () => {
  it("небо над горизонтом — да", () => {
    expect(skyLayoutIsPlausible(mask((_, y) => y < 35))).toBe(true);
  });

  it("небо сквозь ветки до нижнего края, но внизу его меньше, чем вверху, — да", () => {
    expect(skyLayoutIsPlausible(mask((x, y) => y < 40 || (x + y) % 2 === 0))).toBe(true);
  });

  it("фон вокруг предмета по всему кадру — нет", () => {
    expect(skyLayoutIsPlausible(mask((x, y) => !inCircle(x, y)))).toBe(false);
  });

  it("фон, который внизу плотнее, чем вверху, — нет", () => {
    expect(skyLayoutIsPlausible(mask((x, y) => (y > 40 ? !inCircle(x, y) : x < 50)))).toBe(false);
  });

  it("«небо» только под предметом — нет", () => {
    expect(skyLayoutIsPlausible(mask((x, y) => y > 60 && x > 20 && x < 80))).toBe(false);
  });

  it("пустая маска — нет", () => {
    expect(skyLayoutIsPlausible(mask(() => false))).toBe(false);
  });
});
