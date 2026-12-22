import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generations, results } from "@server/db/schema";
import { readFile, saveResultImage } from "@server/files/index";
import { editSavesSettled } from "@server/image-edit/index";
import { annotationOverlay } from "@server/image-edit/annotate";
import { editImageFile } from "@server/image-edit/pixels";
import { ANNOTATION_FONT } from "@shared/photo-edit/annotation-font";
import { generationDetailsSchema } from "@shared/api/generations";
import { COLOR_MODEL_ID, imageEditResponseSchema } from "@shared/api/image-edit";
import { annotationPaths, annotationsSvg, type Annotation } from "@shared/photo-edit/annotations";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Пометки (specs/020-image-annotations): сервер накладывает стрелки, рамки и подписи поверх итога правки — в файле
// они там же и того же цвета, что на экране; остальные пиксели не трогаются, формат файла прежний.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});
afterEach(() => editSavesSettled());

const GRAY = { r: 90, g: 110, b: 130 };
const plain = (format: "png" | "jpeg" = "png") => {
  const image = sharp({ create: { width: 640, height: 480, channels: 3, background: GRAY } });
  return (format === "png" ? image.png() : image.jpeg({ quality: 95 })).toBuffer();
};

const arrow: Annotation = { id: "a", kind: "arrow", from: { x: 0.1, y: 0.5 }, to: { x: 0.6, y: 0.5 }, color: "red", width: 0.02 };
const rect: Annotation = { id: "r", kind: "rect", from: { x: 0.7, y: 0.1 }, to: { x: 0.9, y: 0.4 }, color: "yellow", width: 0.015 };
const text: Annotation = { id: "t", kind: "text", at: { x: 0.05, y: 0.7 }, text: "ЖЖЖ", color: "white", size: 0.12 };

async function pixelsOf(file: Buffer) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (Math.round(y) * info.width + Math.round(x)) * 3;
    return { r: data[i]!, g: data[i + 1]!, b: data[i + 2]! };
  };
  return { at, width: info.width, height: info.height };
}

describe("файл правки с пометками", () => {
  it("только пометки: стрелка, рамка и подпись в пикселях, вдали от них — исходные пиксели без изменений", async () => {
    const out = await editImageFile(await plain(), { recipe: { v: 2, annotations: [arrow, rect, text] } });
    expect(out.format).toBe("png");
    const { at } = await pixelsOf(out.data);
    // Середина стрелки — красная.
    expect(at(200, 240)).toEqual({ r: 255, g: 59, b: 48 });
    // Левая сторона рамки — жёлтая, середина рамки — как была.
    expect(at(448, 100)).toEqual({ r: 255, g: 204, b: 0 });
    expect(at(512, 120)).toEqual(GRAY);
    // В подписи есть белые буквы.
    let white = 0;
    for (let y = 336; y < 420; y += 2) for (let x = 32; x < 300; x += 2) if (at(x, y).r > 240 && at(x, y).b > 240) white += 1;
    expect(white).toBeGreaterThan(100);
    // Угол картинки не тронут — значит, движок цвета не работал.
    expect(at(620, 460)).toEqual(GRAY);
  });

  it("кадр: пометки привязаны к исходной картинке и сдвигаются вместе с ней", async () => {
    const out = await editImageFile(await plain(), { frame: { left: 100, top: 200, width: 400, height: 200 }, recipe: { v: 2, annotations: [arrow] } });
    const { at, width, height } = await pixelsOf(out.data);
    expect({ width, height }).toEqual({ width: 400, height: 200 });
    expect(at(100, 40)).toEqual({ r: 255, g: 59, b: 48 });
    expect(at(100, 150)).toEqual(GRAY);
  });

  it("с правкой цвета: цвет меняет фото, пометка поверх — своего цвета; JPEG остаётся JPEG", async () => {
    const out = await editImageFile(await plain("jpeg"), { recipe: { v: 2, global: { exposure: 100 }, annotations: [arrow] } });
    expect(out.format).toBe("jpeg");
    const { at } = await pixelsOf(out.data);
    const red = at(200, 240);
    expect(red.r).toBeGreaterThan(240);
    expect(red.g).toBeLessThan(80);
    expect(at(620, 460).r).toBeGreaterThan(GRAY.r + 20);
  });
});

describe("память на крупном фото", () => {
  const diagonal: Annotation = { id: "d", kind: "arrow", from: { x: 0.02, y: 0.03 }, to: { x: 0.97, y: 0.96 }, color: "red", width: 0.004 };
  const wide: Annotation = { id: "w", kind: "rect", from: { x: 0.04, y: 0.05 }, to: { x: 0.95, y: 0.93 }, color: "blue", width: 0.003 };
  const sizeOf = (input: unknown) => {
    const match = String(input).match(/width="(\d+)" height="(\d+)"/)!;
    return { width: Number(match[1]), height: Number(match[2]) };
  };

  it("диагональная стрелка и рамка на 80 Мп: слой — плитки не больше 512×512 только вдоль пометок, а не весь кадр", () => {
    const image = { width: 10_000, height: 8_000 };
    const overlay = annotationOverlay([diagonal, wide], image, { left: 0, top: 0, ...image });
    expect(overlay.length).toBeGreaterThan(1);
    let area = 0;
    for (const layer of overlay) {
      const { width, height } = sizeOf(layer.input);
      expect(width).toBeLessThanOrEqual(512);
      expect(height).toBeLessThanOrEqual(512);
      area += width * height;
    }
    // Слой во весь кадр — 80 Мп (~320 МБ в RGBA); вдоль линий — меньше трети.
    expect(area).toBeLessThan(image.width * image.height * 0.3);
  });

  it("30 длинных подписей крупно на 64 Мп: в плитке — только буквы, что её задевают, а не все подписи целиком", () => {
    const image = { width: 8_000, height: 8_000 };
    const line = "Очень длинная подпись ".repeat(5).slice(0, 39);
    const long = (i: number): Annotation => ({
      id: `t${i}`,
      kind: "text",
      at: { x: (i % 3) * 0.3, y: Math.floor(i / 3) * 0.1 },
      text: Array.from({ length: 5 }, () => line).join("\n"),
      color: "white",
      size: 0.02,
    });
    const notes = Array.from({ length: 30 }, (_, i) => long(i));
    const overlay = annotationOverlay(notes, image, { left: 0, top: 0, ...image });
    // Каждая буква — в своих плитках (у края — в 2–4 соседних), обводка и заливка: вместе не больше нескольких
    // одиночных слоёв на весь кадр. Раньше каждая плитка несла все контуры всех подписей — в сотни раз больше.
    const once = annotationsSvg(notes.flatMap((note) => annotationPaths(note, image, ANNOTATION_FONT)), { left: 0, top: 0, ...image }).length;
    const total = overlay.reduce((sum, layer) => sum + String(layer.input).length, 0);
    expect(total).toBeLessThan(once * 4);
  });

  it("плитки дают те же пиксели, что один слой на весь кадр", async () => {
    const image = { width: 1600, height: 1200 };
    const base = await sharp({ create: { ...image, channels: 3, background: GRAY } }).png().toBuffer();
    // Подпись из нескольких строк пересекает границы плиток (512 и 1024) — буквы режутся по плиткам.
    const notes = [diagonal, wide, { ...text, at: { x: 0.2, y: 0.3 }, text: "ЖЖЖ кот\nна окне" }];
    const tiled = await sharp(base).composite(annotationOverlay(notes, image, { left: 0, top: 0, ...image })).raw().toBuffer();
    const svg = annotationsSvg(notes.flatMap((note) => annotationPaths(note, image, ANNOTATION_FONT)), { left: 0, top: 0, ...image });
    const whole = await sharp(base).composite([{ input: Buffer.from(svg), left: 0, top: 0 }]).raw().toBuffer();
    // Расхождение — только сглаживание отдельных точек края (FR-6): немного точек и на несколько единиц яркости.
    let differ = 0;
    let worst = 0;
    for (let i = 0; i < whole.length; i++) {
      const gap = Math.abs(whole[i]! - tiled[i]!);
      worst = Math.max(worst, gap);
      if (gap > 2) differ += 1;
    }
    expect(differ).toBeLessThan(whole.length / 10_000);
    expect(worst).toBeLessThanOrEqual(16);
  });
});

/** Своя готовая картинка в ленте: id работы. */
async function ownImage(userId: string): Promise<string> {
  const resultId = newId();
  const generationId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data: await plain() });
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: "серое",
    modelId: "gpt-image-2.5-flare",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now });
  return resultId;
}

describe("POST /api/image-edits с пометками", () => {
  it("правка только из пометок — новая работа «Обработка», пометки в рецепте подробностей", async () => {
    const me = await loginAs(testDb.current.db, { balance: 0 });
    const resultId = await ownImage(me.user.id);
    const response = await app.request("/api/image-edits", jsonRequest(me.headers, { clientId: crypto.randomUUID(), sourceResultId: resultId, recipe: { v: 2, annotations: [arrow, text] } }));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    await editSavesSettled();
    const [row] = await testDb.current.db.select({ generation: generations, result: results }).from(results).innerJoin(generations, eq(generations.id, results.generationId)).where(eq(results.id, result.id));
    expect(row!.generation).toMatchObject({ status: "completed", priceTotal: 0 });
    const file = (await readFile(deps.config, row!.result.originalKey!))!.data;
    expect((await pixelsOf(file)).at(200, 240)).toEqual({ r: 255, g: 59, b: 48 });

    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${row!.generation.id}`, { headers: me.headers })).json());
    expect(details.params).toMatchObject({ recipe: { annotations: [arrow, text] } });
    // Метка правки цвета — по ней лента подписывает работу «Обработка».
    expect(result.modelId).toBe(COLOR_MODEL_ID);
  });

  it("знаки, которых шрифт не рисует, сервер убирает из подписи до записи: в рецепте тот же текст, что в файле", async () => {
    const me = await loginAs(testDb.current.db, { balance: 0 });
    const resultId = await ownImage(me.user.id);
    const priced = { ...text, text: "Цена 990 ₽ 😀" };
    const response = await app.request("/api/image-edits", jsonRequest(me.headers, { clientId: crypto.randomUUID(), sourceResultId: resultId, recipe: { v: 2, annotations: [priced] } }));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    await editSavesSettled();
    const [row] = await testDb.current.db.select({ generationId: results.generationId }).from(results).where(eq(results.id, result.id));
    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${row!.generationId}`, { headers: me.headers })).json());
    expect(details.params).toMatchObject({ recipe: { annotations: [{ ...priced, text: "Цена 990 ₽ " }] } });
  });

  it("неверная пометка — отказ проверки", async () => {
    const me = await loginAs(testDb.current.db, { balance: 0 });
    const response = await app.request(
      "/api/image-edits",
      jsonRequest(me.headers, { clientId: crypto.randomUUID(), sourceResultId: crypto.randomUUID(), recipe: { v: 2, annotations: [{ ...arrow, color: "pink" }] } }),
    );
    expect(response.status).toBe(422);
  });
});
