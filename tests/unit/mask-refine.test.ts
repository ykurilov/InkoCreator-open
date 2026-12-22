import { describe, expect, it } from "vitest";
import { maskShare, refineToGuide, resizeMask } from "@server/masks/refine";

// Подтяжка грубой маски к краям самой картинки (specs/018-image-lightroom): модель неба видит кадр 320×320, а край
// маски должен лечь на горизонт в полном размере. Синтетика: «небо» — светлая верхняя часть, граница — ломаная.

const W = 256;
const H = 192;
/** Граница неба: зубцы по 8 px, как кроны или крыши. */
const horizon = (x: number) => 80 + (Math.floor(x / 8) % 2) * 12;

function scene() {
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) data[y * W + x] = y < horizon(x) ? 220 : 40;
  return { data, width: W, height: H, channels: 1 as const };
}

/** Что видит модель: та же граница, но в 8 раз мельче и размытая — зубцов нет. */
function coarseMask() {
  const w = W / 8;
  const h = H / 8;
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) data[y * w + x] = y * 8 < 86 ? 255 : 0;
  return { data, width: w, height: h };
}

const at = (mask: { data: ArrayLike<number>; width: number }, x: number, y: number) => mask.data[y * mask.width + x]!;

describe("подтяжка маски к краям", () => {
  it("край ложится на границу картинки, а не на ступеньки грубой маски", () => {
    const refined = refineToGuide(coarseMask(), scene());
    expect(refined.width).toBe(W);
    expect(refined.height).toBe(H);
    let wrong = 0;
    for (let x = 4; x < W - 4; x += 1) {
      const edge = horizon(x);
      // Два пикселя по обе стороны настоящей границы.
      if (at(refined, x, edge - 2) < 160) wrong += 1;
      if (at(refined, x, edge + 1) > 95) wrong += 1;
    }
    expect(wrong / ((W - 8) * 2)).toBeLessThan(0.05);
  });

  it("глубоко внутри областей маска не размывается", () => {
    const refined = refineToGuide(coarseMask(), scene());
    for (const x of [10, 100, 200]) {
      expect(at(refined, x, 20)).toBeGreaterThanOrEqual(250);
      expect(at(refined, x, 170)).toBeLessThanOrEqual(5);
    }
  });

  it("одинаковый вход — одинаковая маска", () => {
    expect(Buffer.from(refineToGuide(coarseMask(), scene()).data).equals(Buffer.from(refineToGuide(coarseMask(), scene()).data))).toBe(true);
  });

  it("однотонная картинка: маска остаётся как была, без выдуманных краёв", () => {
    const flat = { data: new Uint8Array(W * H).fill(128), width: W, height: H, channels: 1 as const };
    const refined = refineToGuide({ data: new Uint8Array(4).fill(255), width: 2, height: 2 }, flat);
    expect(Math.min(...refined.data)).toBeGreaterThanOrEqual(250);
  });
});

describe("размер и доля маски", () => {
  it("resizeMask сохраняет долю", () => {
    const mask = coarseMask();
    const big = resizeMask(mask, W, H);
    expect(big.width).toBe(W);
    expect(Math.abs(maskShare(big) - maskShare(mask))).toBeLessThan(0.02);
  });

  it("доля — средняя сила выделения от 0 до 1", () => {
    expect(maskShare({ data: new Uint8Array([0, 255, 255, 0]), width: 2, height: 2 })).toBeCloseTo(0.5);
    expect(maskShare({ data: new Uint8Array(4), width: 2, height: 2 })).toBe(0);
  });
});
