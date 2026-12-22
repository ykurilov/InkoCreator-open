import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { build } from "vite";
import { compileRecipe } from "@shared/photo-edit/compile";
import type { Region } from "@shared/photo-edit/layers";
import { maskWeightsOf, prepareMasks } from "@shared/photo-edit/masks";
import { renderImage } from "@shared/photo-edit/pixel";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

// Совпадение экрана и файла (specs/018-image-lightroom, FR-5): шейдер экрана (WebGL2 в Chrome) и эталон сервера
// (pixel.ts) на одних и тех же уменьшенных копиях, слоях и рецептах. Допуск: в среднем ≤ 2 уровня из 255, у 99 %
// пикселей ≤ 6. 10 картинок × 15 рецептов; рецепты доводят ползунки до краёв шкал. Выделения: градиенты, кисть,
// сложение частей, маска нейросети с подтяжкой к краям картинки, сумма «всё фото + выделение» за краем шкалы.

test.describe.configure({ mode: "serial" });
test.skip(({ browserName }) => browserName !== "chromium", "Шейдер сверяется в Chrome; Safari — в живой проверке");

const dir = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const aliases = { "@shared": dir("../../shared"), "@": dir("../../src") };

/** Пикселей копии на пиксель файла: экран работает с уменьшенной копией, резкость и шум меряются в пикселях файла. */
const SCALE = 0.5;

const RECIPES: { name: string; recipe: EditRecipe; frame?: Region }[] = [
  { name: "свет вверх, тени и светлые", recipe: { v: 2, global: { exposure: 250, contrast: 40, highlights: -100, shadows: 100 } } },
  { name: "свет вниз, края шкалы", recipe: { v: 2, global: { exposure: -300, whites: 100, blacks: -100, contrast: -100, highlights: 100, shadows: -100 } } },
  { name: "баланс белого и сочность", recipe: { v: 2, global: { temperature: 100, tint: -100, vibrance: 100, saturation: 50 } } },
  { name: "дымка и чёткость плюс", recipe: { v: 2, global: { dehaze: 100, clarity: 100, shadows: 40 } } },
  { name: "туман и мягкость", recipe: { v: 2, global: { dehaze: -80, clarity: -100, texture: -100, vibrance: -60, highlights: 30 } } },
  { name: "детали и шум", recipe: { v: 2, global: { texture: 100, sharpness: 150, noiseReduction: 100, colorNoiseReduction: 100 } } },
  {
    name: "кривые",
    recipe: { v: 2, curve: { rgb: [[0, 20], [64, 40], [192, 220], [255, 240]], r: [[0, 0], [128, 150], [255, 255]], g: [[0, 10], [255, 245]], b: [[0, 0], [100, 80], [255, 255]] } },
  },
  {
    name: "цвет по оттенкам",
    recipe: {
      v: 2,
      mixer: {
        red: { hue: 100, sat: -60, lum: 40 },
        orange: { hue: -50, sat: 80, lum: -100 },
        yellow: { sat: 100 },
        green: { hue: -100, lum: 100 },
        aqua: { sat: -100 },
        blue: { hue: 60, sat: 100, lum: -80 },
        purple: { hue: -100 },
        magenta: { lum: 60, sat: 30 },
      },
    },
  },
  {
    name: "тонирование",
    recipe: {
      v: 2,
      grading: {
        shadows: { hue: 200, sat: 100, lum: -50 },
        midtones: { hue: 30, sat: 60, lum: 20 },
        highlights: { hue: 50, sat: 100, lum: 100 },
        global: { hue: 300, sat: 30 },
        blending: 100,
        balance: -60,
      },
    },
  },
  { name: "виньетка и зерно", recipe: { v: 2, global: { vignette: -100, vignetteMidpoint: 20, vignetteFeather: 90, grain: 100, grainSize: 70, grainRoughness: 100 } } },
  { name: "светлая виньетка и ч/б", recipe: { v: 2, global: { vignette: 80, vignetteMidpoint: 80, vignetteFeather: 10, saturation: -100, contrast: 60, grain: 40 } } },
  {
    name: "всё сразу в кадре",
    frame: { left: 37, top: 21, width: 300, height: 190 },
    recipe: {
      v: 2,
      global: {
        exposure: 60, contrast: 25, highlights: -40, shadows: 35, whites: 20, blacks: -15, temperature: -30, tint: 20, vibrance: 40, saturation: -20,
        texture: 30, clarity: 40, dehaze: 30, sharpness: 60, noiseReduction: 30, colorNoiseReduction: 40, vignette: -40, grain: 25,
      },
      curve: { rgb: [[0, 10], [128, 140], [255, 250]] },
      mixer: { blue: { sat: 40, lum: -30 }, orange: { lum: 20 } },
      grading: { shadows: { hue: 210, sat: 30 }, highlights: { hue: 40, sat: 25 } },
    },
  },
];

/** Маска области (небо), общая для всех картинок (в долях): мягкий овал. */
const AI_MASK: AreaMaskImage = (() => {
  const width = 256;
  const height = 192;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const d = Math.hypot((x - width * 0.55) / (width * 0.3), (y - height * 0.5) / (height * 0.35));
      data[y * width + x] = Math.round(255 * Math.min(1, Math.max(0, (1.1 - d) / 0.2)));
    }
  return { data, width, height };
})();
const AI_MASK_ID = "ai-sky";

RECIPES.push(
  {
    name: "выделения: градиент, круг наружу, обращение",
    recipe: {
      v: 2,
      global: { exposure: 50, saturation: 20 },
      masks: [
        { id: "sky", local: { exposure: -150, highlights: -80, temperature: -60, dehaze: 50 }, parts: [{ op: "add", kind: "linear", from: { x: 0.4, y: 0.1 }, to: { x: 0.6, y: 0.55 } }] },
        {
          id: "edge",
          amount: 70,
          invert: true,
          local: { exposure: 60, contrast: 50, clarity: 80, saturation: -100 },
          parts: [{ op: "add", kind: "radial", center: { x: 0.45, y: 0.55 }, rx: 0.3, ry: 0.18, angle: 25, feather: 60, inside: true }],
        },
      ],
    },
  },
  {
    name: "выделения: кисть, вычесть, пересечь, за краем шкалы, в кадре",
    frame: { left: 20, top: 15, width: 330, height: 220 },
    recipe: {
      v: 2,
      global: { exposure: 300, shadows: 60, texture: 40, sharpness: 100 },
      masks: [
        {
          id: "brush",
          local: { exposure: 400, shadows: 100, texture: -100, sharpness: 150, noiseReduction: 100, tint: 80 },
          parts: [
            { op: "add", kind: "brush", strokes: [
              { points: [0.1, 0.2, 0.3, 0.35, 0.5, 0.3, 0.7, 0.6], size: 0.12, feather: 70, flow: 80 },
              { points: [0.2, 0.7, 0.8, 0.75], size: 0.05, feather: 0, flow: 100 },
              { points: [0.45, 0.35], size: 0.08, feather: 30, flow: 100, erase: true },
            ] },
            { op: "subtract", kind: "radial", center: { x: 0.7, y: 0.6 }, rx: 0.08, ry: 0.08, angle: 0, feather: 50, inside: true },
            { op: "intersect", kind: "linear", from: { x: 0.9, y: 0.5 }, to: { x: 0.2, y: 0.5 } },
          ],
        },
        { id: "warm", local: { temperature: 100, whites: -100, blacks: 100 }, parts: [{ op: "add", kind: "radial", center: { x: 0.3, y: 0.4 }, rx: 0.25, ry: 0.4, angle: -40, feather: 0, inside: false }] },
      ],
    },
  },
  {
    name: "выделения: маска области и обращение",
    recipe: {
      v: 2,
      global: { contrast: 20 },
      masks: [
        { id: "sky", local: { exposure: 120, shadows: 70, clarity: 60, saturation: 40 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId: AI_MASK_ID }] },
        { id: "rest", invert: true, local: { exposure: -100, saturation: -100, dehaze: -60 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId: AI_MASK_ID }] },
        { id: "both", local: { temperature: -50 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId: AI_MASK_ID }, { op: "intersect", kind: "linear", from: { x: 0, y: 0 }, to: { x: 1, y: 1 } }] },
      ],
    },
  },
);

/** Повторяемый «случайный» шум. */
function noise(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff;
  };
}

function synthetic(width: number, height: number, paint: (x: number, y: number, rnd: () => number) => [number, number, number, number?], seed = 1): Pixels {
  const rnd = noise(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = paint(x, y, rnd);
      data.set([r, g, b, a], (y * width + x) * 4);
    }
  return { data, width, height, channels: 4 };
}

async function fixture(name: string, width: number, height: number): Promise<Pixels> {
  const { data, info } = await sharp(dir(`../fixtures/images/${name}`)).resize(width, height, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data), width: info.width, height: info.height, channels: 4 };
}

async function images(): Promise<{ name: string; pixels: Pixels }[]> {
  const W = 400;
  const H = 260;
  const hsv = (h: number, s: number, v: number): [number, number, number] => {
    const f = (n: number) => {
      const k = (n + h / 60) % 6;
      return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
    };
    return [f(5), f(3), f(1)];
  };
  return [
    { name: "астронавт", pixels: await fixture("astronaut.webp", 420, 420) },
    { name: "яблоко", pixels: await fixture("apple.webp", 384, 384) },
    { name: "груша", pixels: await fixture("pear.webp", 360, 300) },
    { name: "все оттенки", pixels: synthetic(W, H, (x, y) => hsv((x / W) * 360, 1 - y / H / 2, 0.3 + (0.7 * y) / H)) },
    { name: "серые ступени с шумом", pixels: synthetic(W, H, (x, _y, rnd) => { const v = Math.floor(x / 25) * 17 + (rnd() - 0.5) * 30; return [v, v, v]; }, 3) },
    {
      name: "пейзаж: небо, земля, края",
      pixels: synthetic(W, H, (x, y, rnd) => {
        const n = (rnd() - 0.5) * 18;
        if (y < H * 0.45) return [150 + (y / H) * 150 + n, 180 + (y / H) * 70 + n, 235 + n];
        const t = Math.sin(x * 0.9) * Math.sin(y * 1.3) * 25;
        if (x > W * 0.6 && y > H * 0.6) return [200 + n, 60 + n, 40 + n];
        return [70 + t + n, 62 + t + n, 40 + t + n];
      }, 5),
    },
    { name: "тёмная", pixels: synthetic(W, H, (x, y, rnd) => [10 + (x % 37) + rnd() * 10, 8 + (y % 23), 20 + rnd() * 20], 7) },
    { name: "пересвет", pixels: synthetic(W, H, (x, y, rnd) => [255 - (x % 19), 250 - rnd() * 15, 230 + (y % 25)], 9) },
    { name: "кожа и одежда", pixels: synthetic(W, H, (x, y, rnd) => (Math.hypot(x - W / 2, y - H / 2) < 90 ? [224 - y / 8, 172 - y / 10, 140 - y / 12] : [40 + rnd() * 30, 60 + (x % 50), 120 + rnd() * 40]), 11) },
    {
      name: "прозрачность и клетка",
      pixels: synthetic(W, H, (x, y) => {
        const cell = ((x >> 4) + (y >> 4)) % 2 ? 230 : 25;
        return [cell, (x * 255) / W, (y * 255) / H, x < W / 3 ? 255 : 200];
      }),
    },
  ];
}

/** Сборка шейдера на страницу — одна на поток тестов, а не на каждый тест. */
let rendererCode: Promise<string> | undefined;
async function pageWithRenderer(page: Page) {
  rendererCode ??= bundleRenderer();
  const code = await rendererCode;
  await page.setContent("<!doctype html><title>parity</title>");
  await page.addScriptTag({ content: code });
}

async function bundleRenderer() {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { alias: aliases },
    build: { write: false, minify: false, lib: { entry: dir("parity/entry.ts"), formats: ["iife"], name: "PhotoGlParityBundle", fileName: () => "parity.js" } },
  });
  const chunk = (Array.isArray(out) ? out[0]! : out) as { output: { type: string; code?: string }[] };
  return chunk.output.find((file) => file.type === "chunk")!.code!;
}

/** Отличия по пикселю: наибольшая разница каналов RGB. */
function difference(a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray) {
  const count = a.length / 4;
  const per = new Uint16Array(count);
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    let worst = 0;
    for (let c = 0; c < 3; c += 1) {
      const d = Math.abs(a[i * 4 + c]! - b[i * 4 + c]!);
      sum += d;
      worst = Math.max(worst, d);
    }
    per[i] = worst;
  }
  const sorted = per.slice().sort();
  return { mean: sum / (count * 3), p99: sorted[Math.floor(count * 0.99)]!, max: sorted[count - 1]! };
}

test("экран совпадает с файлом: 10 картинок × 15 рецептов", async ({ page }) => {
  test.setTimeout(240_000);
  await pageWithRenderer(page);
  const areas = { [AI_MASK_ID]: AI_MASK };
  const report: string[] = [];
  const failures: string[] = [];
  for (const { name, pixels } of await images()) {
    await page.evaluate(
      ([b64, w, h, scale]) => (window as never as { PhotoGlParity: { load: (...a: unknown[]) => void } }).PhotoGlParity.load(b64, w, h, scale),
      [Buffer.from(pixels.data).toString("base64"), pixels.width, pixels.height, SCALE] as const,
    );
    await page.evaluate(
      (list) => (window as never as { PhotoGlParity: { areas: (...a: unknown[]) => void } }).PhotoGlParity.areas(list),
      { [AI_MASK_ID]: { b64: Buffer.from(AI_MASK.data).toString("base64"), width: AI_MASK.width, height: AI_MASK.height } },
    );
    for (const { name: recipeName, recipe, frame } of RECIPES) {
      const area = frame && frame.left + frame.width <= pixels.width && frame.top + frame.height <= pixels.height ? frame : null;
      const normal = normalizeRecipe(recipe);
      const whole = { left: 0, top: 0, width: pixels.width, height: pixels.height };
      const maskWeights = normal.masks ? maskWeightsOf(prepareMasks(normal.masks, pixels, areas), pixels, area ?? whole) : undefined;
      const reference = renderImage(pixels, compileRecipe(normal), { scale: SCALE, ...(area ? { frame: area } : {}), ...(maskWeights ? { maskWeights } : {}) });
      const b64 = await page.evaluate(
        ([r, f]) => (window as never as { PhotoGlParity: { render: (...a: unknown[]) => string } }).PhotoGlParity.render(r, f),
        [recipe, area] as const,
      );
      const screen = new Uint8Array(Buffer.from(b64, "base64"));
      expect(screen.length, `${name} / ${recipeName}: размер`).toBe(reference.data.length);
      const d = difference(screen, reference.data);
      if (maskWeights) {
        // Выделения действительно меняют картинку: иначе совпадение ничего не доказывает.
        const plain = renderImage(pixels, compileRecipe(normal), { scale: SCALE, ...(area ? { frame: area } : {}) });
        expect(difference(plain.data, reference.data).mean, `${name} / ${recipeName}: выделения не сработали`).toBeGreaterThan(3);
      }
      const line = `${name} / ${recipeName}: среднее ${d.mean.toFixed(2)}, 99 % ≤ ${d.p99}, худший ${d.max}`;
      report.push(line);
      if (d.mean > 2 || d.p99 > 6) failures.push(line);
    }
  }
  await test.info().attach("совпадение", { body: report.join("\n"), contentType: "text/plain" });
  console.log(report.join("\n"));
  expect(failures, "расхождения сверх FR-5").toEqual([]);
});

test("заливка выделения: где выделено — красноватая, где нет — как была", async ({ page }) => {
  await pageWithRenderer(page);
  const pixels = synthetic(200, 100, () => [120, 120, 120]);
  await page.evaluate(
    ([b64, w, h, scale]) => (window as never as { PhotoGlParity: { load: (...a: unknown[]) => void } }).PhotoGlParity.load(b64, w, h, scale),
    [Buffer.from(pixels.data).toString("base64"), pixels.width, pixels.height, SCALE] as const,
  );
  const recipe: EditRecipe = { v: 2, masks: [{ id: "left", local: { exposure: 10 }, parts: [{ op: "add", kind: "linear", from: { x: 0.3, y: 0.5 }, to: { x: 0.4, y: 0.5 } }] }] };
  const render = (show: string | null) =>
    page.evaluate(([r, s]) => (window as never as { PhotoGlParity: { render: (...a: unknown[]) => string } }).PhotoGlParity.render(r, null, s), [recipe, show] as const);
  const plain = Buffer.from(await render(null), "base64");
  const shown = Buffer.from(await render("left"), "base64");
  const at = (data: Buffer, x: number) => [...data.subarray((50 * 200 + x) * 4, (50 * 200 + x) * 4 + 3)];
  const [r = 0, g = 0, b = 0] = at(shown, 20);
  expect(r).toBeGreaterThan(at(plain, 20)[0]! + 30);
  expect(g).toBeLessThan(at(plain, 20)[1]! - 30);
  expect(b).toBeLessThan(r - 60);
  expect(at(shown, 180)).toEqual(at(plain, 180));
});

// Замер без проверок (только печатает время кадра) — в отдельной группе замеров: pnpm test:e2e:speed.
test("скорость кадра: копия 2048 и 1600, полный набор настроек @speed", async ({ page }) => {
  test.skip(!process.env.E2E_SPEED, "замер скорости — отдельной группой: pnpm test:e2e:speed");
  await pageWithRenderer(page);
  const heavy = RECIPES.find((r) => r.name === "всё сразу в кадре")!.recipe;
  // С выделениями: всё сразу + два выделения кистью и кругом поверх.
  const withMasks = { ...heavy, masks: RECIPES.find((r) => r.name.startsWith("выделения: кисть"))!.recipe.masks };
  const lines: string[] = [];
  for (const [width, height] of [[2048, 1365], [1600, 1067]] as const) {
    const pixels = synthetic(width, height, (x, y, rnd) => [(x * 255) / width, (y * 255) / height, rnd() * 255], 13);
    await page.evaluate(
      ([b64, w, h, scale]) => (window as never as { PhotoGlParity: { load: (...a: unknown[]) => void } }).PhotoGlParity.load(b64, w, h, scale),
      [Buffer.from(pixels.data).toString("base64"), width, height, SCALE] as const,
    );
    const bench = (r: EditRecipe) => page.evaluate((x) => (window as never as { PhotoGlParity: { bench: (...a: unknown[]) => number } }).PhotoGlParity.bench(x, 10), r);
    const ms = await bench(heavy);
    const masked = await bench(withMasks);
    lines.push(`${width}×${height}: ${ms.toFixed(1)} мс на кадр, с выделениями ${masked.toFixed(1)} мс`);
  }
  console.log(lines.join("\n"));
  await test.info().attach("скорость", { body: lines.join("\n"), contentType: "text/plain" });
});
