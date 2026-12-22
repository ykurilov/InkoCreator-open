import { describe, expect, it } from "vitest";
import { compileRecipe } from "@shared/photo-edit/compile";
import { GLOBAL_CONTROLS } from "@shared/photo-edit/controls";
import { LOOK_IDS } from "@shared/photo-edit/look-list";
import { LOOK_RECIPES, lookRecipe } from "@shared/photo-edit/looks";
import { renderImage } from "@shared/photo-edit/pixel";
import type { Pixels } from "@shared/photo-edit/pixels";
import { isNeutralRecipe, normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";
import { AUTO_KEYS, autoAdjustments, histogramOf, summaryOf } from "@shared/photo-edit/stats";

// Стили и «Авто» редактора (specs/018-image-lightroom): стиль заполняет ползунки, «Авто» — баланс белого и свет.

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

/** Сцена с полным диапазоном: небо, земля с фактурой, цветные пятна; tone и cast сдвигают её. */
function scene(tone = 1, cast: [number, number, number] = [1, 1, 1], seed = 3) {
  const rnd = noise(seed);
  return image(200, 140, (x, y) => {
    const n = (rnd() - 0.5) * 10;
    let rgb: number[];
    if (y < 60) rgb = [150 + y + n, 175 + y / 2 + n, 215 + n];
    else if (x > 130 && y > 90) rgb = [190 + n, 70 + n, 50 + n];
    else rgb = [20 + (x % 50) * 2.6 + n, 22 + (x % 50) * 2.5 + n, 18 + (x % 50) * 2.4 + n];
    return rgb.map((v, c) => Math.max(0, Math.min(255, 255 * ((v / 255) ** (1 / tone)) * cast[c]!)));
  });
}

const render = (source: Pixels, recipe: EditRecipe) => renderImage(source, compileRecipe(normalizeRecipe(recipe)));
const meanChannel = (p: Pixels, c: number) => {
  let sum = 0;
  for (let i = c; i < p.data.length; i += p.channels) sum += p.data[i]!;
  return sum / (p.width * p.height);
};
const chroma = (p: Pixels) => {
  let sum = 0;
  for (let i = 0; i < p.data.length; i += p.channels) sum += Math.max(p.data[i]!, p.data[i + 1]!, p.data[i + 2]!) - Math.min(p.data[i]!, p.data[i + 1]!, p.data[i + 2]!);
  return sum / (p.width * p.height);
};
const neutralOf = Object.fromEntries(GLOBAL_CONTROLS.map((c) => [c.id, c.neutral])) as Record<string, number>;

describe("стили", () => {
  it("у каждого стиля из списка есть значения; они уже в шкалах и что-то меняют", () => {
    for (const id of LOOK_IDS) {
      const recipe = LOOK_RECIPES[id];
      expect(recipe, id).toBeDefined();
      expect(normalizeRecipe(recipe), id).toEqual(recipe);
      expect(isNeutralRecipe(recipe), id).toBe(false);
      expect(recipe.look, id).toBeUndefined();
      expect(recipe.masks, id).toBeUndefined();
    }
  });

  it("сила 100 — сам стиль, сила 0 — без изменений, поля look нет", () => {
    for (const id of LOOK_IDS) {
      expect(lookRecipe(id, 100)).toEqual(LOOK_RECIPES[id]);
      expect(isNeutralRecipe(lookRecipe(id, 0))).toBe(true);
      expect(lookRecipe(id, 60).look).toBeUndefined();
    }
  });

  it("половина силы — ползунки на полпути от «без изменений», кривые к прямой, оттенок круга тот же", () => {
    for (const id of LOOK_IDS) {
      const full = LOOK_RECIPES[id];
      const half = lookRecipe(id, 50);
      expect(normalizeRecipe(half)).toEqual(half);
      for (const [key, value] of Object.entries(full.global ?? {})) {
        const neutral = neutralOf[key]!;
        expect(Math.abs((half.global?.[key as keyof typeof half.global] ?? neutral) - (neutral + (value! - neutral) / 2)), `${id}.${key}`).toBeLessThanOrEqual(0.5);
      }
      for (const [channel, points] of Object.entries(full.curve ?? {})) {
        const halfPoints = half.curve?.[channel as keyof typeof half.curve];
        for (const [x, y] of points!) {
          const expected = x + (y - x) / 2;
          // Точка, которая встала на прямую, может быть отброшена нормализацией — тогда проверять нечего.
          const found = halfPoints?.find(([hx]) => hx === x);
          if (found) expect(Math.abs(found[1] - expected), `${id}.curve.${channel}`).toBeLessThanOrEqual(0.5);
        }
      }
      for (const wheel of ["shadows", "midtones", "highlights", "global"] as const) {
        const fullWheel = full.grading?.[wheel];
        if (!fullWheel?.sat) continue;
        expect(half.grading?.[wheel]?.hue ?? 0, `${id}.${wheel}`).toBe(fullWheel.hue ?? 0);
        expect(Math.abs((half.grading?.[wheel]?.sat ?? 0) - fullWheel.sat / 2)).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it("каждый стиль на 100 % считается движком и меняет картинку; ч/б — без цвета", () => {
    const source = scene();
    for (const id of LOOK_IDS) {
      const out = render(source, lookRecipe(id, 100));
      let diff = 0;
      for (let i = 0; i < out.data.length; i += 1) diff += Math.abs(out.data[i]! - source.data[i]!);
      expect(diff / out.data.length, id).toBeGreaterThan(2);
      if (id === "bw-contrast" || id === "bw-soft") expect(chroma(out), id).toBeLessThan(2);
    }
    expect(meanChannel(render(source, lookRecipe("sepia", 100)), 0)).toBeGreaterThan(meanChannel(render(source, lookRecipe("sepia", 100)), 2) + 8);
  });
});

describe("гистограмма и сводка", () => {
  it("гистограмма считает только непрозрачные пиксели и доли выбитых", () => {
    const pixels = image(10, 10, (x) => (x < 2 ? [0, 0, 0, 255] : x < 3 ? [255, 255, 255, 255] : x < 5 ? [90, 90, 90, 0] : [128, 64, 32, 255]), 4);
    const histogram = histogramOf(pixels);
    const total = (bins: Uint32Array) => bins.reduce((sum, n) => sum + n, 0);
    expect(total(histogram.luma)).toBe(80);
    expect(total(histogram.r)).toBe(80);
    expect(histogram.r[128]).toBe(50);
    expect(histogram.clippedDark).toBeCloseTo(20 / 80, 5);
    expect(histogram.clippedLight).toBeCloseTo(10 / 80, 5);
  });

  it("сводка: средний цвет, яркость, края яркости; с весами — только по выделенному", () => {
    const pixels = image(20, 10, (x) => (x < 10 ? [200, 40, 40] : [40, 40, 200]));
    const all = summaryOf(pixels);
    expect(all.mean.r).toBeCloseTo(120, 0);
    expect(all.brightest).toBeGreaterThan(all.darkest);
    const left = new Uint8Array(200).map((_, i) => (i % 20 < 10 ? 255 : 0));
    const red = summaryOf(pixels, left);
    expect(red.mean.r).toBeCloseTo(200, 0);
    expect(red.mean.b).toBeCloseTo(40, 0);
    expect(red.saturation).toBeGreaterThan(50);
    expect(summaryOf(image(4, 4, () => [128, 128, 128])).saturation).toBe(0);
  });
});

describe("«Авто»", () => {
  const keysOk = (adjust: Record<string, number>) => {
    for (const [key, value] of Object.entries(adjust)) {
      expect(AUTO_KEYS as readonly string[]).toContain(key);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).not.toBe(0);
    }
  };

  it("синий оттенок — теплее, и после правки серое почти серое", () => {
    const cold = scene(1, [0.85, 0.95, 1.12]);
    const adjust = autoAdjustments(cold);
    keysOk(adjust);
    expect(adjust.temperature ?? 0).toBeGreaterThan(10);
    const out = render(cold, { v: 2, global: adjust });
    const castBefore = meanChannel(cold, 2) - meanChannel(cold, 0);
    const castAfter = meanChannel(out, 2) - meanChannel(out, 0);
    expect(Math.abs(castAfter)).toBeLessThan(Math.abs(castBefore) * 0.6);
  });

  it("тёмное — светлее, пересвеченное — темнее, нормальное почти не трогает", () => {
    const dark = autoAdjustments(scene(0.45));
    keysOk(dark);
    expect(dark.exposure ?? 0).toBeGreaterThan(30);
    const bright = autoAdjustments(scene(2.4));
    keysOk(bright);
    expect(bright.exposure ?? 0).toBeLessThan(-20);
    const fine = autoAdjustments(scene());
    keysOk(fine);
    expect(Math.abs(fine.exposure ?? 0)).toBeLessThan(60);
    expect(Math.abs(fine.temperature ?? 0)).toBeLessThan(25);
  });

  it("после «Авто» середина яркости ближе к средней, чем была", () => {
    const source = scene(0.45);
    const out = render(source, { v: 2, global: autoAdjustments(source) });
    expect(Math.abs(summaryOf(out).median - 112)).toBeLessThan(Math.abs(summaryOf(source).median - 112) * 0.6);
  });

  it("прозрачные пиксели не влияют; результат повторяется", () => {
    const base = scene();
    const withAlpha = image(base.width, base.height, (x, y) => {
      const i = (y * base.width + x) * 3;
      return x < 60 ? [0, 0, 255, 0] : [base.data[i]!, base.data[i + 1]!, base.data[i + 2]!, 255];
    }, 4);
    const opaque = image(base.width - 60, base.height, (x, y) => {
      const i = (y * base.width + x + 60) * 3;
      return [base.data[i]!, base.data[i + 1]!, base.data[i + 2]!];
    });
    const a = autoAdjustments(withAlpha);
    const b = autoAdjustments(opaque);
    for (const key of AUTO_KEYS) expect(Math.abs((a[key] ?? 0) - (b[key] ?? 0)), key).toBeLessThanOrEqual(8);
    expect(autoAdjustments(withAlpha)).toEqual(a);
  });
});
