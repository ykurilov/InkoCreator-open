import { describe, expect, it } from "vitest";
import {
  COLOR_CONTROLS,
  NEUTRAL_COLOR,
  applyColor,
  autoColor,
  colorStats,
  isNeutralColor,
  normalizeColor,
  type ColorPixels,
  type ColorSettings,
} from "@shared/color";

// Цвет и свет (specs/017-image-color): одна и та же функция считает картинку на экране и в файле. Нулевые
// настройки пикселей не меняют, каждая настройка действует в свою сторону, одинаковый вход — одинаковый результат.

/** Фото-подобная картинка: плавные переходы, тёмное и светлое, мелкие детали. */
function scene(width = 96, height = 64, channels: 3 | 4 = 3): ColorPixels {
  const data = new Uint8ClampedArray(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels;
      const detail = (x + y) % 4 < 2 ? 18 : -18;
      data[at] = 40 + (x / width) * 170 + detail;
      data[at + 1] = 60 + (y / height) * 130 + detail;
      data[at + 2] = 90 + ((x + y) / (width + height)) * 100 + detail;
      if (channels === 4) data[at + 3] = (x * 3 + y) % 256;
    }
  }
  return { data, width, height, channels };
}

const copy = (pixels: ColorPixels): ColorPixels => ({ ...pixels, data: new Uint8ClampedArray(pixels.data) });

async function adjusted(settings: Partial<ColorSettings>, pixels = scene()) {
  const out = copy(pixels);
  applyColor(out, normalizeColor(settings), { unit: Math.max(out.width, out.height) });
  return out;
}

const means = (pixels: ColorPixels) => colorStats(pixels).mean;

/** Сумма модулей разницы соседних пикселей по яркости: мерило мелких деталей. */
function edgeEnergy({ data, width, height, channels }: ColorPixels) {
  let sum = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 1; x < width; x += 1) {
      const at = (y * width + x) * channels;
      sum += Math.abs(data[at + 1]! - data[at + 1 - channels]!);
    }
  }
  return sum;
}

function spread(pixels: ColorPixels) {
  const stats = colorStats(pixels);
  return stats.brightest - stats.darkest;
}

/** Насколько каналы пикселя расходятся между собой: мерило насыщенности. */
function chroma({ data, channels }: ColorPixels) {
  let sum = 0;
  for (let at = 0; at < data.length; at += channels) sum += Math.max(data[at]!, data[at + 1]!, data[at + 2]!) - Math.min(data[at]!, data[at + 1]!, data[at + 2]!);
  return sum;
}

describe("настройки", () => {
  it("у каждой настройки понятная подпись, группа и шкала; нули — без изменений", () => {
    expect(COLOR_CONTROLS.map((control) => control.id).sort()).toEqual(Object.keys(NEUTRAL_COLOR).sort());
    for (const control of COLOR_CONTROLS) {
      expect(control.label).toMatch(/^[А-ЯЁ]/);
      expect(control.min).toBeLessThan(control.max);
      expect(NEUTRAL_COLOR[control.id]).toBe(0);
    }
    expect(isNeutralColor(NEUTRAL_COLOR)).toBe(true);
    expect(isNeutralColor({ ...NEUTRAL_COLOR, contrast: 1 })).toBe(false);
  });

  it("нормализация: недостающие — нули, дробные округляются, лишнее за шкалой срезается", () => {
    const normal = normalizeColor({ contrast: 12.6, sharpness: -40, temperature: 300 });
    expect(normal.contrast).toBe(13);
    expect(normal.sharpness).toBe(0);
    expect(normal.temperature).toBe(100);
    expect(normal.saturation).toBe(0);
  });
});

describe("applyColor", () => {
  it("нулевые настройки не меняют ни одного пикселя", async () => {
    const pixels = scene();
    expect((await adjusted({}, pixels)).data).toEqual(pixels.data);
  });

  it("одинаковый вход — одинаковый результат", async () => {
    const settings = { temperature: -30, contrast: 25, clarity: 40, sharpness: 50, saturation: 20 };
    expect((await adjusted(settings)).data).toEqual((await adjusted(settings)).data);
  });

  it("размер и прозрачность не меняются", async () => {
    const pixels = scene(40, 30, 4);
    const out = await adjusted({ exposure: 40, saturation: -50, sharpness: 80, clarity: 60 }, pixels);
    expect(out.data.length).toBe(pixels.data.length);
    for (let at = 3; at < pixels.data.length; at += 4) expect(out.data[at]).toBe(pixels.data[at]);
  });

  it("тепло: плюс — краснее и не синее, минус — синее", async () => {
    const before = means(scene());
    const warm = means(await adjusted({ temperature: 50 }));
    const cool = means(await adjusted({ temperature: -50 }));
    expect(warm.r - warm.b).toBeGreaterThan(before.r - before.b + 10);
    expect(cool.b - cool.r).toBeGreaterThan(before.b - before.r + 10);
  });

  it("сила как у привычных фоторедакторов: −45 — явно холоднее, ±100 — сильно, но без выбитых каналов", async () => {
    const gray = (settings: Partial<ColorSettings>) => adjusted(settings, { data: new Uint8ClampedArray([128, 128, 128]), width: 1, height: 1, channels: 3 }).then((out) => [...out.data]);
    const [r45, , b45] = await gray({ temperature: -45 });
    expect(b45! - r45!).toBeGreaterThanOrEqual(35);
    const [r100, , b100] = await gray({ temperature: -100 });
    expect(b100! - r100!).toBeGreaterThanOrEqual(80);
    expect(b100!).toBeLessThan(220);
    const [rt, gt] = await gray({ tint: 100 });
    expect(rt! - gt!).toBeGreaterThanOrEqual(35);
  });

  it("оттенок: плюс — пурпурнее (меньше зелёного), минус — зеленее", async () => {
    const before = means(scene());
    const magenta = means(await adjusted({ tint: 50 }));
    const green = means(await adjusted({ tint: -50 }));
    expect(magenta.g - (magenta.r + magenta.b) / 2).toBeLessThan(before.g - (before.r + before.b) / 2 - 5);
    expect(green.g - (green.r + green.b) / 2).toBeGreaterThan(before.g - (before.r + before.b) / 2 + 5);
  });

  it("яркость: плюс светлее, минус темнее", async () => {
    const before = colorStats(scene()).brightness;
    expect(colorStats(await adjusted({ exposure: 50 })).brightness).toBeGreaterThan(before + 15);
    expect(colorStats(await adjusted({ exposure: -50 })).brightness).toBeLessThan(before - 15);
  });

  it("средние тона: плюс светлее середина, края на месте", async () => {
    const before = colorStats(scene());
    const lighter = colorStats(await adjusted({ midtones: 50 }));
    expect(lighter.median).toBeGreaterThan(before.median + 10);
    expect(colorStats(await adjusted({ midtones: -50 })).median).toBeLessThan(before.median - 10);
  });

  it("контраст: плюс шире разброс, минус уже", async () => {
    const before = spread(scene());
    expect(spread(await adjusted({ contrast: 60 }))).toBeGreaterThan(before + 10);
    expect(spread(await adjusted({ contrast: -60 }))).toBeLessThan(before - 10);
  });

  it("тени и светлые участки: тени минус — темнее тёмное, светлые плюс — светлее светлое", async () => {
    const before = colorStats(scene());
    expect(colorStats(await adjusted({ shadows: -50 })).darkest).toBeLessThan(before.darkest - 10);
    expect(colorStats(await adjusted({ shadows: 50 })).darkest).toBeGreaterThan(before.darkest + 10);
    expect(colorStats(await adjusted({ highlights: 50 })).brightest).toBeGreaterThan(before.brightest + 10);
    expect(colorStats(await adjusted({ highlights: -50 })).brightest).toBeLessThan(before.brightest - 10);
  });

  it("насыщенность: плюс ярче цвета, минус −100 — серая картинка", async () => {
    const before = chroma(scene());
    expect(chroma(await adjusted({ saturation: 50 }))).toBeGreaterThan(before * 1.2);
    expect(chroma(await adjusted({ saturation: -100 }))).toBeLessThan(before * 0.05);
  });

  it("резкость и чёткость добавляют мелкие детали, чёткость минус — сглаживает", async () => {
    const before = edgeEnergy(scene());
    expect(edgeEnergy(await adjusted({ sharpness: 80 }))).toBeGreaterThan(before * 1.1);
    expect(edgeEnergy(await adjusted({ clarity: 80 }))).toBeGreaterThan(before * 1.02);
    expect(edgeEnergy(await adjusted({ clarity: -80 }))).toBeLessThan(before);
  });

  it("детали в долях картинки: на уменьшенной копии резкость действует так же", async () => {
    // Полоса шириной в 1/8 картинки: на большой и на малой копии после правки — один и тот же профиль.
    const stripes = (width: number): ColorPixels => {
      const height = 8;
      const data = new Uint8ClampedArray(width * height * 3);
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) data.fill(x < width / 2 ? 80 : 170, (y * width + x) * 3, (y * width + x) * 3 + 3);
      return { data, width, height, channels: 3 };
    };
    const big = await adjusted({ clarity: 80 }, stripes(800));
    const small = await adjusted({ clarity: 80 }, stripes(200));
    for (const share of [0.3, 0.45, 0.55, 0.7]) {
      const at = (width: number) => (4 * width + Math.round(share * width)) * 3;
      expect(Math.abs(big.data[at(800)]! - small.data[at(200)]!)).toBeLessThanOrEqual(4);
    }
  });
});

describe("сводка и авто", () => {
  it("сводка: средние каналы, яркость, края и выбитые пиксели", () => {
    const stats = colorStats(scene());
    expect(stats.mean.r).toBeGreaterThan(0);
    expect(stats.darkest).toBeLessThan(stats.median);
    expect(stats.median).toBeLessThan(stats.brightest);
    expect(stats.clippedDark).toBeGreaterThanOrEqual(0);
    expect(stats.clippedLight).toBeLessThanOrEqual(1);
  });

  it("авто: синяя бледная картинка — теплее и с растянутыми краями; после авто цвет ровнее", async () => {
    const pale: ColorPixels = (() => {
      const base = scene();
      const data = new Uint8ClampedArray(base.data.length);
      for (let at = 0; at < data.length; at += 3) {
        const gray = 90 + (base.data[at + 1]! - 60) * 0.5;
        data[at] = gray * 0.8;
        data[at + 1] = gray * 0.92;
        data[at + 2] = gray * 1.2;
      }
      return { ...base, data };
    })();
    const auto = autoColor(pale);
    expect(auto.temperature).toBeGreaterThan(10);
    expect(auto.shadows).toBeLessThan(0);
    expect(auto.highlights).toBeGreaterThan(0);
    const before = colorStats(pale);
    const after = colorStats(await adjusted(auto, pale));
    expect(Math.abs(after.mean.b - after.mean.r)).toBeLessThan(Math.abs(before.mean.b - before.mean.r));
    expect(after.brightest - after.darkest).toBeGreaterThan(before.brightest - before.darkest);
  });

  it("авто на ровной серой картинке ничего не трогает", () => {
    const data = new Uint8ClampedArray(32 * 32 * 3);
    for (let at = 0; at < data.length; at += 3) data.fill(Math.floor(at / 3) % 256, at, at + 3);
    const auto = autoColor({ data, width: 32, height: 32, channels: 3 });
    expect(Math.abs(auto.temperature)).toBeLessThanOrEqual(1);
    expect(Math.abs(auto.tint)).toBeLessThanOrEqual(1);
  });
});
