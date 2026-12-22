import { execFileSync } from "node:child_process";
import sharp from "sharp";
import { editImageFile } from "../server/image-edit/pixels.ts";
import { compileRecipe } from "../shared/photo-edit/compile.ts";
import { coarseLayersOf } from "../shared/photo-edit/layers.ts";
import { maskWeightsOf, prepareMasks, type AreaMaskImages } from "../shared/photo-edit/masks.ts";
import { prepareRender, renderStrip } from "../shared/photo-edit/pixel.ts";
import type { AreaMaskImage, Pixels } from "../shared/photo-edit/pixels.ts";
import { normalizeRecipe, type EditRecipe } from "../shared/photo-edit/recipe.ts";

// Замер сохранения правки по рецепту с выделениями: где уходит время и сколько памяти у двух сохранений сразу.
// Запуск: node --expose-gc --import tsx scripts/bench-recipe-save.ts [ширина×высота …] (по умолчанию 4096×4096 и 6000×4000).

const GLOBAL = { tint: -4, blacks: -40, whites: 11, exposure: 55, highlights: -36, temperature: 9 };
const ai = (maskId: string, area: "subject" | "background" = "subject") => ({ op: "add" as const, area, kind: "ai" as const, maskId });
const RECIPES: Record<string, EditRecipe> = {
  "всё фото": normalizeRecipe({ v: 2, global: GLOBAL }),
  "1 выделение": normalizeRecipe({ v: 2, global: GLOBAL, masks: [{ id: "m1", name: "Главный объект", local: { exposure: 45 }, parts: [ai("a")] }] }),
  "3 выделения": normalizeRecipe({
    v: 2,
    global: GLOBAL,
    masks: [
      { id: "m1", name: "Главный объект", local: { exposure: 45 }, parts: [ai("a")] },
      { id: "m2", name: "Фон", local: { saturation: -30, clarity: 20 }, parts: [ai("a", "background")] },
      { id: "m3", name: "Градиент", local: { temperature: 20 }, parts: [{ op: "add", kind: "linear", from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.6 } }, ai("a")] },
    ],
  } as never),
};

/** Картинка с деталями: плавные переходы, мелкий узор и «объект» — светлый эллипс в середине. */
function picture(width: number, height: number): Pixels {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const inside = ((x / width - 0.5) / 0.3) ** 2 + ((y / height - 0.55) / 0.38) ** 2 < 1;
      const detail = 30 * Math.sin(x / 5) * Math.sin(y / 7);
      data[i] = inside ? 200 + detail : (x * 160) / width + detail;
      data[i + 1] = inside ? 150 + detail : 90 + detail;
      data[i + 2] = inside ? 110 : (y * 200) / height;
    }
  return { data, width, height, channels: 3 };
}

/** Маска «объекта» длинной стороной 1024 с краем, чуть мимо края на картинке. */
function subjectMask(width: number, height: number): AreaMaskImage {
  const scale = 1024 / Math.max(width, height);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1)
    for (let x = 0; x < w; x += 1) {
      const d = ((x / w - 0.5) / 0.305) ** 2 + ((y / h - 0.55) / 0.385) ** 2;
      data[y * w + x] = Math.round(255 * Math.min(1, Math.max(0, (1.04 - d) / 0.08)));
    }
  return { data, width: w, height: h };
}

const ms = (from: number) => `${Math.round(performance.now() - from)} мс`;

/** Пик памяти процесса, пока идёт работа. */
async function peakRss<T>(work: () => Promise<T>): Promise<{ value: T; peak: number }> {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
  try {
    const value = await work();
    return { value, peak: Math.max(peak, process.memoryUsage().rss) };
  } finally {
    clearInterval(timer);
  }
}
const mb = (bytes: number) => `${Math.round(bytes / 2 ** 20)} МБ`;

async function phases(source: Pixels, areas: AreaMaskImages, name: string, recipe: EditRecipe) {
  const edit = compileRecipe(recipe);
  let t = performance.now();
  const coarse = coarseLayersOf(source, edit.needs);
  const coarseTime = ms(t);
  t = performance.now();
  const masks = recipe.masks?.length ? prepareMasks(recipe.masks, source, areas) : null;
  const prepTime = ms(t);
  const frame = { left: 0, top: 0, width: source.width, height: source.height };
  const plan = prepareRender(source, edit, { frame, coarse });
  // Строки — на четверти кадра в одном потоке (полный кадр ×4).
  const rows = Math.round(source.height / 4);
  const out: Pixels = { data: new Uint8Array(source.width * rows * 3), width: source.width, height: rows, channels: 3 };
  const outPlan = { ...plan, frame: { ...frame, height: rows } };
  const weights = masks ? maskWeightsOf(masks, source, frame) : undefined;
  if (weights) {
    const count = masks!.masks.length;
    const buf = new Float32Array(source.width * count);
    t = performance.now();
    for (let y = 0; y < rows; y += 1) weights(y, buf);
    console.log(`    ${name}: веса строк (¼ кадра, 1 поток) ${ms(t)}`);
  }
  t = performance.now();
  for (let y = 0; y < rows; y += 256) renderStrip(outPlan, y, Math.min(rows, y + 256), out, weights);
  console.log(`    ${name}: крупные слои ${coarseTime}, подготовка выделений ${prepTime}, строки с весами (¼ кадра, 1 поток) ${ms(t)}`);
}

/** Одно или несколько сохранений сразу в чистом процессе: время и прирост памяти от покоя до пика. */
async function saveRun(width: number, height: number, recipeName: string, count: number) {
  const jpeg = await sharp(picture(width, height).data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const areas: AreaMaskImages = { a: subjectMask(width, height) };
  global.gc?.();
  const rest = process.memoryUsage().rss;
  const t = performance.now();
  const { peak } = await peakRss(() => Promise.all(Array.from({ length: count }, () => editImageFile(jpeg, { recipe: RECIPES[recipeName]!, areas }))));
  console.log(`    ${recipeName}${count > 1 ? ` ×${count} сразу` : ""}: ${ms(t)}, память +${mb(peak - rest)} (покой ${mb(rest)}, пик ${mb(peak)})`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--save") {
    const [w, h] = args[1]!.split(/[x×]/).map(Number) as [number, number];
    await saveRun(w, h, args[2]!, Number(args[3] ?? 1));
    process.exit(0);
  }
  const sizes = (args.length ? args : ["4096x4096", "6000x4000"]).map((s) => s.split(/[x×]/).map(Number) as [number, number]);
  for (const [width, height] of sizes) {
    const source = picture(width, height);
    const areas: AreaMaskImages = { a: subjectMask(width, height) };
    console.log(`\n${width}×${height} (${((width * height) / 1e6).toFixed(1)} Мп)`);
    console.log("  по шагам:");
    for (const [name, recipe] of Object.entries(RECIPES)) await phases(source, areas, name, recipe);
    console.log("  сохранение целиком (2 потока, каждое в своём процессе):");
    const runs: [string, number][] = [...Object.keys(RECIPES).map((name) => [name, 1] as [string, number]), ["всё фото", 2], ["1 выделение", 2], ["3 выделения", 2]];
    for (const [name, count] of runs)
      execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, "--save", `${width}x${height}`, name, String(count)], { stdio: "inherit" });
  }
  process.exit(0);
}

void main();
