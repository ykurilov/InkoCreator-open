import { describe, expect, it } from "vitest";
import { compileRecipe, curveTable, CURVE_SIZE } from "@shared/photo-edit/compile";
import { coarseLayersOf, fineLayersOf, LayerScratch, layerRadii } from "@shared/photo-edit/layers";
import { renderImage, type MaskWeights } from "@shared/photo-edit/pixel";
import type { Pixels } from "@shared/photo-edit/pixels";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

// Эталон движка редактора (specs/018-image-lightroom): то, что сохраняет сервер, и то, с чем сверяется экран.
// Картинки — синтетические: на них видно, куда должен сдвинуться каждый ползунок.

/** Повторяемый «случайный» шум: тесты не зависят от запуска. */
function noise(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff;
  };
}

function image(width: number, height: number, paint: (x: number, y: number) => number[], channels: 3 | 4 = 3): Pixels {
  const data = new Uint8ClampedArray(width * height * channels);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const color = paint(x, y);
      for (let c = 0; c < channels; c += 1) data[(y * width + x) * channels + c] = color[c] ?? 255;
    }
  return { data, width, height, channels };
}

/** «Фото»: небо-градиент сверху, тёмная земля с фактурой снизу, цветные пятна, шум. */
function photo(width = 240, height = 160, seed = 7, channels: 3 | 4 = 3) {
  const rnd = noise(seed);
  return image(
    width,
    height,
    (x, y) => {
      const n = (rnd() - 0.5) * 16;
      if (y < height * 0.45) return [120 + (y / height) * 150 + n, 160 + (y / height) * 100 + n, 230 + n, 255];
      const texture = Math.sin(x * 0.9) * Math.sin(y * 1.3) * 18;
      if (x > width * 0.6 && y > height * 0.6) return [200 + n, 60 + n, 40 + n, 255];
      return [70 + texture + n, 60 + texture + n, 40 + texture + n, 200];
    },
    channels,
  );
}

const lumaAt = (p: Pixels, i: number) => 0.2126 * p.data[i * p.channels]! + 0.7152 * p.data[i * p.channels + 1]! + 0.0722 * p.data[i * p.channels + 2]!;
const pixelCount = (p: Pixels) => p.width * p.height;
const meanOf = (p: Pixels, pick: (i: number) => number, where: (x: number, y: number) => boolean = () => true) => {
  let sum = 0;
  let count = 0;
  for (let y = 0; y < p.height; y += 1)
    for (let x = 0; x < p.width; x += 1) {
      if (!where(x, y)) continue;
      sum += pick(y * p.width + x);
      count += 1;
    }
  return sum / count;
};
const meanLuma = (p: Pixels, where?: (x: number, y: number) => boolean) => meanOf(p, (i) => lumaAt(p, i), where);
const channelMean = (p: Pixels, c: number, where?: (x: number, y: number) => boolean) => meanOf(p, (i) => p.data[i * p.channels + c]!, where);
const chroma = (p: Pixels, where?: (x: number, y: number) => boolean) =>
  meanOf(
    p,
    (i) => {
      const [r, g, b] = [p.data[i * p.channels]!, p.data[i * p.channels + 1]!, p.data[i * p.channels + 2]!];
      return Math.max(r, g, b) - Math.min(r, g, b);
    },
    where,
  );
const lumaStd = (p: Pixels) => {
  const mean = meanLuma(p);
  return Math.sqrt(meanOf(p, (i) => (lumaAt(p, i) - mean) ** 2));
};
/** Мелкие детали: насколько пиксель отличается от соседей. */
const detail = (p: Pixels, where: (x: number, y: number) => boolean = () => true) => {
  let sum = 0;
  let count = 0;
  for (let y = 1; y < p.height - 1; y += 1)
    for (let x = 1; x < p.width - 1; x += 1) {
      if (!where(x, y)) continue;
      const i = y * p.width + x;
      const around = (lumaAt(p, i - 1) + lumaAt(p, i + 1) + lumaAt(p, i - p.width) + lumaAt(p, i + p.width)) / 4;
      sum += Math.abs(lumaAt(p, i) - around);
      count += 1;
    }
  return sum / count;
};
const maxDiff = (a: Pixels, b: Pixels) => {
  let max = 0;
  for (let i = 0; i < a.data.length; i += 1) max = Math.max(max, Math.abs(a.data[i]! - b.data[i]!));
  return max;
};

const render = (source: Pixels, recipe: Partial<EditRecipe>, options?: Parameters<typeof renderImage>[2]) =>
  renderImage(source, compileRecipe(normalizeRecipe({ v: 2, ...recipe })), options);
const withGlobal = (source: Pixels, global: Record<string, number>) => render(source, { global });

const SKY = (_x: number, y: number) => y < 50;
const GROUND = (x: number, y: number) => y > 90 && x < 120;

describe("эталон: без изменений", () => {
  it("пустой рецепт — те же пиксели и та же прозрачность", () => {
    const source = photo(240, 160, 3, 4);
    const out = render(source, {});
    expect(out).toMatchObject({ width: 240, height: 160, channels: 4 });
    expect(Buffer.from(out.data).equals(Buffer.from(source.data))).toBe(true);
  });

  it("нулевой ползунок не меняет картинку даже рядом с другими", () => {
    const source = photo();
    const a = withGlobal(source, { contrast: 30 });
    const b = withGlobal(source, { contrast: 30, vignette: 0, grain: 0, texture: 0 });
    expect(maxDiff(a, b)).toBe(0);
  });
});

describe("эталон: каждый ползунок двигает картинку туда, куда обещает", () => {
  const source = photo();
  const base = { luma: meanLuma(source), std: lumaStd(source), chroma: chroma(source) };

  it("экспозиция: светлее и темнее", () => {
    expect(meanLuma(withGlobal(source, { exposure: 100 }))).toBeGreaterThan(base.luma + 15);
    expect(meanLuma(withGlobal(source, { exposure: -100 }))).toBeLessThan(base.luma - 15);
  });

  it("контраст: больше и меньше разброс", () => {
    expect(lumaStd(withGlobal(source, { contrast: 80 }))).toBeGreaterThan(base.std * 1.1);
    expect(lumaStd(withGlobal(source, { contrast: -80 }))).toBeLessThan(base.std * 0.9);
  });

  it("тени поднимают тёмное и почти не трогают небо; светлые — наоборот", () => {
    const shadows = withGlobal(source, { shadows: 100 });
    expect(meanLuma(shadows, GROUND)).toBeGreaterThan(meanLuma(source, GROUND) + 15);
    expect(Math.abs(meanLuma(shadows, SKY) - meanLuma(source, SKY))).toBeLessThan(6);
    const highlights = withGlobal(source, { highlights: -100 });
    expect(meanLuma(highlights, SKY)).toBeLessThan(meanLuma(source, SKY) - 10);
    expect(Math.abs(meanLuma(highlights, GROUND) - meanLuma(source, GROUND))).toBeLessThan(6);
  });

  it("тени +100 не делают картинку плоской: фактура земли остаётся", () => {
    expect(detail(withGlobal(source, { shadows: 100 }), GROUND)).toBeGreaterThan(detail(source, GROUND) * 0.9);
  });

  it("белые и чёрные двигают края яркости", () => {
    expect(meanLuma(withGlobal(source, { whites: 100 }), SKY)).toBeGreaterThan(meanLuma(source, SKY) + 4);
    expect(meanLuma(withGlobal(source, { blacks: -100 }), GROUND)).toBeLessThan(meanLuma(source, GROUND) - 4);
    expect(meanLuma(withGlobal(source, { blacks: 100 }), GROUND)).toBeGreaterThan(meanLuma(source, GROUND) + 4);
  });

  it("тепло и оттенок", () => {
    const warm = withGlobal(source, { temperature: 60 });
    expect(channelMean(warm, 0) - channelMean(warm, 2)).toBeGreaterThan(channelMean(source, 0) - channelMean(source, 2) + 10);
    const magenta = withGlobal(source, { tint: 60 });
    expect(channelMean(magenta, 1)).toBeLessThan(channelMean(source, 1) - 4);
  });

  it("насыщенность и сочность; −100 насыщенности — серое", () => {
    expect(chroma(withGlobal(source, { saturation: 50 }))).toBeGreaterThan(base.chroma * 1.2);
    expect(chroma(withGlobal(source, { vibrance: 60 }))).toBeGreaterThan(base.chroma * 1.1);
    expect(chroma(withGlobal(source, { vibrance: -60 }))).toBeLessThan(base.chroma * 0.9);
    expect(chroma(withGlobal(source, { saturation: -100 }))).toBeLessThan(1.5);
  });

  it("сочность бережёт насыщенное больше, чем блёклое", () => {
    const vivid = withGlobal(source, { vibrance: 80 });
    const red = (x: number, y: number) => x > 150 && y > 100;
    const dull = GROUND;
    expect(chroma(vivid, dull) / chroma(source, dull)).toBeGreaterThan(chroma(vivid, red) / chroma(source, red));
  });

  it("чёткость, текстура и резкость добавляют детали; минус — сглаживает", () => {
    for (const id of ["clarity", "texture", "sharpness"]) expect(detail(withGlobal(source, { [id]: 100 }), GROUND)).toBeGreaterThan(detail(source, GROUND) * 1.05);
    for (const id of ["clarity", "texture"]) expect(detail(withGlobal(source, { [id]: -100 }), GROUND)).toBeLessThan(detail(source, GROUND) * 0.97);
  });

  it("дымка: плюс — плотнее и насыщеннее, минус — блёклее", () => {
    const hazy = image(200, 140, (x, y) => [150 + (x % 40) + y / 4, 155 + (x % 40), 165 + (y % 30)]);
    expect(lumaStd(withGlobal(hazy, { dehaze: 80 }))).toBeGreaterThan(lumaStd(hazy) * 1.1);
    expect(lumaStd(withGlobal(hazy, { dehaze: -80 }))).toBeLessThan(lumaStd(hazy) * 0.9);
  });

  it("шумоподавление убирает шум, цветной — цветные пятна", () => {
    const rnd = noise(11);
    const noisy = image(160, 120, () => [128 + (rnd() - 0.5) * 40, 128 + (rnd() - 0.5) * 40, 128 + (rnd() - 0.5) * 40]);
    expect(detail(withGlobal(noisy, { noiseReduction: 100 }))).toBeLessThan(detail(noisy) * 0.8);
    expect(chroma(withGlobal(noisy, { colorNoiseReduction: 100 }))).toBeLessThan(chroma(noisy) * 0.6);
  });

  it("виньетка: минус затемняет углы, плюс высветляет, центр почти тот же", () => {
    const grey = image(200, 120, () => [128, 128, 128]);
    const corner = (x: number, y: number) => x < 12 && y < 12;
    const center = (x: number, y: number) => Math.abs(x - 100) < 10 && Math.abs(y - 60) < 10;
    const dark = withGlobal(grey, { vignette: -80 });
    expect(meanLuma(dark, corner)).toBeLessThan(100);
    expect(Math.abs(meanLuma(dark, center) - 128)).toBeLessThan(3);
    expect(meanLuma(withGlobal(grey, { vignette: 80 }), corner)).toBeGreaterThan(150);
  });

  it("зерно: шум на ровном сером, одинаковый при повторе", () => {
    const grey = image(160, 120, () => [128, 128, 128]);
    const grain = withGlobal(grey, { grain: 60 });
    expect(detail(grain)).toBeGreaterThan(1);
    expect(maxDiff(grain, withGlobal(grey, { grain: 60 }))).toBe(0);
    // Клетка зерна — доля кадра: размер заметен, когда она больше точки (копия на экране — около 1600 точек).
    const screen = image(1600, 1200, () => [128, 128, 128]);
    expect(detail(withGlobal(screen, { grain: 60, grainSize: 100 }))).toBeLessThan(detail(withGlobal(screen, { grain: 60, grainSize: 0 })));
  });

  it("зерно не зависит от размера копии: на уменьшенной втрое — тот же узор в той же доле кадра", () => {
    const small = withGlobal(image(400, 300, () => [128, 128, 128]), { grain: 60, grainSize: 100 });
    const big = withGlobal(image(1200, 900, () => [128, 128, 128]), { grain: 60, grainSize: 100 });
    // Центр точки (x, y) копии совпадает с центром точки (3x + 1, 3y + 1) полной картинки.
    let off = 0;
    for (let y = 0; y < 300; y += 1)
      for (let x = 0; x < 400; x += 1) if (Math.abs(lumaAt(small, y * 400 + x) - lumaAt(big, (3 * y + 1) * 1200 + 3 * x + 1)) > 1) off += 1;
    expect(off / (400 * 300)).toBeLessThan(0.01);
  });
});

describe("эталон: кривые, цвет по оттенкам, тонирование", () => {
  const patches = image(160, 80, (x, y) => (y < 40 ? (x < 80 ? [40, 70, 200] : [200, 50, 40]) : [x, x, x]));
  const blue = (x: number, y: number) => y < 40 && x < 80;
  const red = (x: number, y: number) => y < 40 && x >= 80;
  const greys = (_x: number, y: number) => y >= 40;

  it("общая кривая поднимает середину, кривая R — только красный", () => {
    const lifted = render(patches, { curve: { rgb: [[0, 0], [128, 170], [255, 255]] } });
    expect(meanLuma(lifted, greys)).toBeGreaterThan(meanLuma(patches, greys) + 15);
    const redder = render(patches, { curve: { r: [[0, 0], [128, 170], [255, 255]] } });
    expect(channelMean(redder, 0, greys)).toBeGreaterThan(channelMean(patches, 0, greys) + 15);
    expect(Math.abs(channelMean(redder, 2, greys) - channelMean(patches, 2, greys))).toBeLessThan(0.5);
  });

  it("цвет по оттенкам: синий бледнеет и темнеет, красный не трогается", () => {
    const out = render(patches, { mixer: { blue: { sat: -100, lum: -60 } } });
    expect(chroma(out, blue)).toBeLessThan(chroma(patches, blue) * 0.35);
    expect(meanLuma(out, blue)).toBeLessThan(meanLuma(patches, blue));
    expect(maxDiff(image(80, 40, (x, y) => [...out.data.slice(((y * 160 + x + 80) * 3), (y * 160 + x + 80) * 3 + 3)]), image(80, 40, () => [200, 50, 40]))).toBeLessThanOrEqual(1);
    void red;
  });

  it("сдвиг оттенка красного к оранжевому", () => {
    const out = render(patches, { mixer: { red: { hue: 100 } } });
    expect(channelMean(out, 1, red)).toBeGreaterThan(channelMean(patches, 1, red) + 10);
  });

  it("тонирование теней в синий: тёмное синеет, светлое почти нет", () => {
    const out = render(patches, { grading: { shadows: { hue: 220, sat: 60 } } });
    const darkGreys = (x: number, y: number) => y >= 40 && x < 40;
    const lightGreys = (x: number, y: number) => y >= 40 && x > 140;
    expect(channelMean(out, 2, darkGreys) - channelMean(out, 0, darkGreys)).toBeGreaterThan(5);
    expect(Math.abs(channelMean(out, 2, lightGreys) - channelMean(out, 0, lightGreys))).toBeLessThan(3);
  });

  it("таблица кривой: проходит через точки, не убывает", () => {
    const table = curveTable([[0, 10], [64, 50], [200, 190], [255, 250]]);
    expect(table).toHaveLength(CURVE_SIZE);
    expect(table[0]).toBeCloseTo(10 / 255, 4);
    expect(table[Math.round((64 / 255) * (CURVE_SIZE - 1))]).toBeCloseTo(50 / 255, 2);
    for (let i = 1; i < table.length; i += 1) expect(table[i]!).toBeGreaterThanOrEqual(table[i - 1]! - 1e-7);
  });
});

describe("эталон: надёжность", () => {
  const source = photo(200, 150, 5, 4);
  const extremes = (sign: 1 | -1): Partial<EditRecipe> => ({
    global: {
      exposure: 400 * sign, contrast: 100 * sign, highlights: 100 * sign, shadows: 100 * sign, whites: 100 * sign, blacks: 100 * sign,
      temperature: 100 * sign, tint: 100 * sign, vibrance: 100 * sign, saturation: 100 * sign, texture: 100 * sign, clarity: 100 * sign,
      dehaze: 100 * sign, sharpness: 150, noiseReduction: 100, colorNoiseReduction: 100, vignette: 100 * sign, grain: 100,
    },
    curve: { rgb: [[0, 255], [255, 0]] },
    mixer: { red: { hue: 100 * sign, sat: 100 * sign, lum: 100 * sign } },
    grading: { shadows: { hue: 300, sat: 100, lum: 100 * sign }, highlights: { hue: 60, sat: 100, lum: -100 * sign }, blending: 100, balance: 100 * sign },
  });

  it("крайние значения: картинка считается, прозрачность цела", () => {
    for (const sign of [1, -1] as const) {
      const out = render(source, extremes(sign));
      for (let i = 3; i < out.data.length; i += 4) expect(out.data[i]).toBe(source.data[i]);
    }
  });

  it("без ореолов: тени +100 у резкой границы — тёмное ровное до самого края", () => {
    const edge = image(200, 100, (x) => (x < 100 ? [40, 40, 40] : [230, 230, 230]));
    const out = withGlobal(edge, { shadows: 100, highlights: -100, clarity: 60 });
    const near = channelMean(out, 1, (x) => x >= 96 && x < 99);
    const far = channelMean(out, 1, (x) => x >= 10 && x < 40);
    expect(far).toBeGreaterThan(55);
    expect(Math.abs(near - far)).toBeLessThan(8);
  });

  it("одинаковый вход — одинаковый результат; полосы любой высоты дают то же самое", () => {
    const recipe: Partial<EditRecipe> = { global: { exposure: 40, shadows: 60, highlights: -40, clarity: 50, texture: 40, sharpness: 80, dehaze: 30, noiseReduction: 40, colorNoiseReduction: 50, grain: 30, vignette: -30 } };
    const whole = render(source, recipe, { stripRows: 1000 });
    expect(maxDiff(whole, render(source, recipe, { stripRows: 1000 }))).toBe(0);
    expect(maxDiff(whole, render(source, recipe, { stripRows: 17 }))).toBe(0);
  });

  it("кадр — окно той же картинки: без виньетки и зерна совпадает с вырезкой из целой", () => {
    const recipe: Partial<EditRecipe> = { global: { exposure: 20, clarity: 60, texture: 50, shadows: 50, dehaze: 40, noiseReduction: 50 } };
    const whole = render(source, recipe);
    const frame = { left: 30, top: 20, width: 120, height: 90 };
    const part = render(source, recipe, { frame });
    expect(part).toMatchObject({ width: 120, height: 90 });
    const cut = image(120, 90, (x, y) => [...whole.data.slice(((y + 20) * 200 + x + 30) * 4, ((y + 20) * 200 + x + 30) * 4 + 4)], 4);
    expect(maxDiff(part, cut)).toBe(0);
  });

  it("выделение на всю картинку с силой 1 = те же настройки на всё фото; с силой 0 — ничего", () => {
    const plain = photo(120, 90, 9);
    const recipe = normalizeRecipe({
      v: 2,
      global: { contrast: 20 },
      masks: [{ id: "m", local: { exposure: 50, clarity: 40, temperature: 30 }, parts: [{ op: "add", kind: "linear", from: { x: 0, y: 0 }, to: { x: 0, y: 1 } }] }],
    });
    const everywhere: MaskWeights = (_row, out) => out.fill(1);
    const nowhere: MaskWeights = (_row, out) => out.fill(0);
    const masked = renderImage(plain, compileRecipe(recipe), { maskWeights: everywhere });
    const global = withGlobal(plain, { contrast: 20, exposure: 50, clarity: 40, temperature: 30 });
    expect(maxDiff(masked, global)).toBeLessThanOrEqual(1);
    expect(maxDiff(renderImage(plain, compileRecipe(recipe), { maskWeights: nowhere }), withGlobal(plain, { contrast: 20 }))).toBeLessThanOrEqual(1);
  });
});

describe("слои", () => {
  it("мелкие слои полосы совпадают со слоями всей картинки", () => {
    const source = photo(180, 140, 2);
    const radii = layerRadii(180, 1);
    const needs = compileRecipe(normalizeRecipe({ global: { texture: 50, sharpness: 50, noiseReduction: 50, colorNoiseReduction: 50 } })).needs;
    const whole = fineLayersOf(source, { left: 0, top: 0, width: 180, height: 140 }, needs, radii);
    const strip = fineLayersOf(source, { left: 0, top: 20, width: 180, height: 100 }, needs, radii);
    const margin = strip.margin;
    for (const key of ["texture", "sharp", "nr", "cbBlur", "crBlur"] as const) {
      const a = whole[key]!;
      const b = strip[key]!;
      for (let y = 20 + margin; y < 120 - margin; y += 1)
        for (let x = 0; x < 180; x += 1) expect(b[(y - 20) * 180 + x]).toBe(a[y * 180 + x]);
    }
  });

  it("рабочие массивы одни на все полосы: слои те же, что посчитанные с нуля", () => {
    const source = photo(180, 140, 4);
    const radii = layerRadii(180, 1);
    const needs = compileRecipe(normalizeRecipe({ global: { texture: 50, sharpness: 50, noiseReduction: 50, colorNoiseReduction: 50 } })).needs;
    const scratch = new LayerScratch();
    for (const region of [{ left: 0, top: 0, width: 180, height: 90 }, { left: 10, top: 50, width: 150, height: 70 }, { left: 0, top: 0, width: 180, height: 140 }]) {
      const fresh = fineLayersOf(source, region, needs, radii);
      const reused = fineLayersOf(source, region, needs, radii, scratch);
      for (const key of ["luma", "texture", "sharp", "nr", "cbBlur", "crBlur"] as const) expect(Array.from(reused[key]!), key).toEqual(Array.from(fresh[key]!));
    }
  });

  it("крупные слои считаются по уменьшенной копии и не зависят от правки", () => {
    const source = photo(1200, 800, 4);
    const coarse = coarseLayersOf(source, compileRecipe(normalizeRecipe({ global: { shadows: 10, clarity: 10, dehaze: 10 } })).needs);
    expect(Math.max(coarse.width, coarse.height)).toBeLessThanOrEqual(512);
    expect(coarse.tone && coarse.clarity && coarse.haze).toBeTruthy();
    for (const value of coarse.tone!.a) expect(Number.isFinite(value)).toBe(true);
  });
});
