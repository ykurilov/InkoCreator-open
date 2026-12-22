import { describe, expect, it } from "vitest";
import { compileRecipe } from "@shared/photo-edit/compile";
import { downscalePlanes } from "@shared/photo-edit/layers";
import { maskPlanes, maskWeightsOf, prepareMasks, type AreaMaskImages } from "@shared/photo-edit/masks";
import { renderImage } from "@shared/photo-edit/pixel";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import { normalizeRecipe, type Mask, type MaskPart } from "@shared/photo-edit/recipe";

// Выделения в движке (specs/018-image-lightroom, этап 5): кисть, градиенты и маски нейросети в долях исходной
// картинки, сложение частей, подтяжка маски нейросети к краям самой картинки. Вес выделения 0–1 в каждой точке.

function flat(width: number, height: number, paint: (x: number, y: number) => number = () => 128): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const v = paint(x, y);
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  return { data, width, height, channels: 4 };
}

const mask = (parts: MaskPart[], extra: Partial<Mask> = {}): Mask => ({ id: "m", local: { exposure: 100 }, parts, ...extra });

/** Веса всей картинки: одно выделение → weight(x, y). */
function weightsOf(source: Pixels, masks: Mask[], areas: AreaMaskImages = {}) {
  const planes = maskPlanes(prepareMasks(masks, source, areas), source);
  const count = masks.length;
  return (x: number, y: number, k = 0) => planes[(y * source.width + x) * count + k]!;
}

describe("градиенты", () => {
  const source = flat(100, 50);

  it("линейный: у from — полностью, к to — на нет, между — плавно и по убыванию", () => {
    const w = weightsOf(source, [mask([{ op: "add", kind: "linear", from: { x: 0.25, y: 0.5 }, to: { x: 0.75, y: 0.5 } }])]);
    expect(w(10, 25)).toBe(1);
    expect(w(24, 10)).toBe(1);
    expect(w(90, 25)).toBe(0);
    expect(w(50, 25)).toBeCloseTo(0.5, 1);
    for (let x = 1; x < 100; x += 1) expect(w(x, 25)).toBeLessThanOrEqual(w(x - 1, 25));
  });

  it("круглый: внутри полностью, снаружи нет; inside: false — наоборот; угол поворачивает овал", () => {
    const square = flat(100, 100);
    const radial = (angle: number, inside = true, feather = 0): MaskPart => ({ op: "add", kind: "radial", center: { x: 0.5, y: 0.5 }, rx: 0.3, ry: 0.1, angle, feather, inside });
    const flatOval = weightsOf(square, [mask([radial(0)])]);
    expect(flatOval(50, 50)).toBe(1);
    expect(flatOval(75, 50)).toBe(1);
    expect(flatOval(50, 75)).toBe(0);
    const turned = weightsOf(square, [mask([radial(90)])]);
    expect(turned(75, 50)).toBe(0);
    expect(turned(50, 75)).toBe(1);
    const outside = weightsOf(square, [mask([radial(0, false)])]);
    expect(outside(50, 50)).toBe(0);
    expect(outside(50, 75)).toBe(1);
    const soft = weightsOf(square, [mask([radial(0, true, 100)])]);
    expect(soft(50, 50)).toBeCloseTo(1, 1);
    expect(soft(65, 50)).toBeGreaterThan(0.05);
    expect(soft(65, 50)).toBeLessThan(0.95);
  });
});

describe("кисть", () => {
  const source = flat(100, 100);
  const line = (extra: Partial<{ size: number; feather: number; flow: number; erase: boolean }> = {}) => ({
    points: [0.2, 0.5, 0.8, 0.5],
    size: 0.1,
    feather: 0,
    flow: 100,
    ...extra,
  });

  it("штрих: на линии — полностью, дальше радиуса — нет; нажим ослабляет", () => {
    const w = weightsOf(source, [mask([{ op: "add", kind: "brush", strokes: [line()] }])]);
    expect(w(50, 50)).toBe(1);
    expect(w(50, 53)).toBe(1);
    expect(w(50, 60)).toBe(0);
    expect(w(10, 50)).toBe(0);
    const weak = weightsOf(source, [mask([{ op: "add", kind: "brush", strokes: [line({ flow: 50 })] }])]);
    expect(weak(50, 50)).toBeCloseTo(0.5, 5);
  });

  it("мягкая кисть сходит на нет плавно; ластик стирает поверх", () => {
    const soft = weightsOf(source, [mask([{ op: "add", kind: "brush", strokes: [line({ feather: 100 })] }])]);
    expect(soft(50, 50)).toBeCloseTo(1, 1);
    expect(soft(50, 52)).toBeGreaterThan(soft(50, 54));
    expect(soft(50, 54)).toBeGreaterThan(0);
    const erased = weightsOf(source, [
      mask([{ op: "add", kind: "brush", strokes: [line(), { points: [0.5, 0.5], size: 0.1, feather: 0, flow: 100, erase: true }] }]),
    ]);
    expect(erased(50, 50)).toBe(0);
    expect(erased(30, 50)).toBe(1);
  });

  it("точка без движения — кружок", () => {
    const w = weightsOf(source, [mask([{ op: "add", kind: "brush", strokes: [{ points: [0.5, 0.5], size: 0.2, feather: 0, flow: 100 }] }])]);
    expect(w(50, 50)).toBe(1);
    expect(w(57, 50)).toBe(1);
    expect(w(50, 63)).toBe(0);
  });
});

describe("сложение частей", () => {
  const source = flat(100, 100);
  const left: MaskPart = { op: "add", kind: "linear", from: { x: 0, y: 0.5 }, to: { x: 0.01, y: 0.5 } };
  const top: MaskPart = { op: "add", kind: "linear", from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.01 } };
  const circle: MaskPart = { op: "add", kind: "radial", center: { x: 0.5, y: 0.5 }, rx: 0.2, ry: 0.2, angle: 0, feather: 0, inside: true };

  it("добавить, вычесть, пересечь; обратить — всё, кроме выделенного", () => {
    const union = weightsOf(source, [mask([circle, { ...left, to: { x: 0.2, y: 0.5 }, from: { x: 0.1, y: 0.5 } }])]);
    expect(union(50, 50)).toBe(1);
    expect(union(5, 90)).toBe(1);
    expect(union(90, 90)).toBe(0);
    const cut = weightsOf(source, [mask([circle, { ...top, op: "subtract", from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.51 } }])]);
    expect(cut(50, 40)).toBe(0);
    expect(cut(50, 60)).toBe(1);
    const both = weightsOf(source, [mask([circle, { op: "intersect", kind: "linear", from: { x: 0, y: 0.5 }, to: { x: 0.5, y: 0.5 } }])]);
    expect(both(35, 50)).toBeGreaterThan(0);
    expect(both(65, 50)).toBe(0);
    const inverted = weightsOf(source, [mask([circle], { invert: true })]);
    expect(inverted(50, 50)).toBe(0);
    expect(inverted(5, 5)).toBe(1);
  });

  it("несколько выделений — каждое своим весом; без частей — ноль", () => {
    const w = weightsOf(source, [mask([circle]), mask([], { id: "empty" }), mask([circle], { id: "inv", invert: true })]);
    expect([w(50, 50, 0), w(50, 50, 1), w(50, 50, 2)]).toEqual([1, 0, 0]);
    expect([w(5, 5, 0), w(5, 5, 1), w(5, 5, 2)]).toEqual([0, 0, 1]);
  });
});

describe("маска нейросети", () => {
  // Картинка 400×200: слева тёмное, справа светлое, граница на x = 206. Маска модели маленькая (32×16, клетка 12,5 px):
  // её ступенька — на x = 200, мимо края картинки.
  const source = flat(400, 200, (x) => (x < 206 ? 40 : 210));
  const coarse: AreaMaskImage = (() => {
    const width = 32;
    const height = 16;
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data[y * width + x] = x < 16 ? 0 : 255;
    return { data, width, height };
  })();
  const sky = (): MaskPart => ({ op: "add", kind: "ai", area: "sky", maskId: "ai-1" });

  it("край ложится на край картинки, а не на ступеньки маленькой маски", () => {
    const w = weightsOf(source, [mask([sky()])], { "ai-1": coarse });
    expect(w(190, 100)).toBeLessThan(0.1);
    expect(w(203, 100)).toBeLessThan(0.2);
    expect(w(209, 100)).toBeGreaterThan(0.8);
    expect(w(20, 100)).toBeLessThan(0.02);
    expect(w(380, 100)).toBeGreaterThan(0.98);
  });

  it("нет файла — выделение пустое", () => {
    const missing = weightsOf(source, [mask([sky()])]);
    expect(missing(380, 100)).toBe(0);
  });

  it("маска нейросети крупнее рабочей копии (CPU-upscale): цвета не искажаются полосами и край ложится точно", () => {
    // 1. Увеличение в 3 раза (100×50 → 300×150) на однородной картинке: без нулевых полос и искажения яркости.
    const uniform = flat(100, 50, () => 200);
    const [r, g, b] = downscalePlanes(uniform, 300, 150, "srgb") as [Float64Array, Float64Array, Float64Array];
    for (const plane of [r, g, b]) {
      for (let i = 0; i < plane.length; i += 1) expect(plane[i]).toBeCloseTo(200 / 255, 6);
    }

    // 2. Реальный сценарий предпросмотра: рабочая копия 400×200, AI-маска 1024×512 (ступенька x=512, край картинки x=201).
    const previewSource = flat(400, 200, (x) => (x < 201 ? 40 : 210));
    const largeMask: AreaMaskImage = (() => {
      const width = 1024;
      const height = 512;
      const data = new Uint8Array(width * height);
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data[y * width + x] = x < 512 ? 0 : 255;
      return { data, width, height };
    })();
    const w = weightsOf(previewSource, [mask([sky()])], { "ai-1": largeMask });
    expect(w(198, 100)).toBeLessThan(0.1);
    expect(w(200, 100)).toBeLessThan(0.2);
    expect(w(202, 100)).toBeGreaterThan(0.8);
    expect(w(20, 100)).toBeLessThan(0.02);
    expect(w(380, 100)).toBeGreaterThan(0.98);
  });
});

describe("веса в расчёте картинки", () => {
  const source = flat(120, 80, (x, y) => 60 + ((x * 3 + y * 5) % 90));
  const recipe = normalizeRecipe({
    v: 2,
    global: { contrast: 10 },
    masks: [{ id: "a", local: { exposure: 100, temperature: 40 }, parts: [{ op: "add", kind: "radial", center: { x: 0.3, y: 0.5 }, rx: 0.2, ry: 0.2, angle: 0, feather: 60, inside: true }] }],
  });

  it("по кадру: вес точки кадра — вес той же точки исходной; меняется только выделенное", () => {
    const prepared = prepareMasks(recipe.masks!, source, {});
    const frame = { left: 10, top: 5, width: 100, height: 70 };
    const planes = maskPlanes(prepared, source);
    const weights = maskWeightsOf(prepared, source, frame);
    const row = new Float32Array(frame.width);
    for (const y of [0, 30, 69]) {
      weights(y, row);
      for (let x = 0; x < frame.width; x += 1) expect(row[x]).toBe(planes[(frame.top + y) * source.width + frame.left + x]);
    }
    const edit = compileRecipe(recipe);
    const withMask = renderImage(source, edit, { frame, maskWeights: weights });
    const without = renderImage(source, edit, { frame });
    const at = (pixels: Pixels, x: number, y: number) => pixels.data[(y * frame.width + x) * 4]!;
    // Центр выделения (36, 40 в исходной) — светлее; далеко справа — как без выделения.
    expect(at(withMask, 26, 35)).toBeGreaterThan(at(without, 26, 35) + 20);
    expect(at(withMask, 95, 35)).toBe(at(without, 95, 35));
  });
});
