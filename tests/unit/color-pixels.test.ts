import { readFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { applyColor, normalizeColor, type ColorPixels } from "@shared/color";
import { EditImageError, colorSummaryOf, editImageFile } from "@server/image-edit/pixels";

// Цвет и свет на сервере (specs/017-image-color): файл новой работы. Размер как был, прозрачность цела, формат как у
// кадрирования, одинаковый вход — одинаковый файл. Главное — сохранённое совпадает с тем, что экран показал на
// уменьшенной копии той же функцией. Настоящее фото — астронавт NASA (общественное достояние).

const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");
const SETTINGS = normalizeColor({ temperature: -35, tint: 10, exposure: 15, contrast: 30, shadows: -10, highlights: 10, midtones: 10, saturation: 25, clarity: 40, sharpness: 50 });

/** Большое «фото»: астронавт, растянутый до 1600 px. */
const bigPhoto = () => sharp(ASTRONAUT).resize(1600, 1600).png().toBuffer();

async function rgbOf(data: Buffer, side?: number) {
  let pipeline = sharp(data).rotate();
  if (side) pipeline = pipeline.resize(side, side, { fit: "inside" });
  const { data: raw, info } = await pipeline.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(raw), width: info.width, height: info.height, channels: 3 as const };
}

const meanDiff = (a: ColorPixels, b: ColorPixels) => {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 1) sum += Math.abs(a.data[i]! - b.data[i]!);
  return sum / a.data.length;
};

describe("правка цвета на сервере", () => {
  it("размер не меняется, PNG остаётся PNG, прозрачность цела", async () => {
    const raw = Buffer.alloc(120 * 80 * 4);
    for (let i = 0; i < 120 * 80; i += 1) raw.set([i % 200, (i * 3) % 256, 90, (i * 7) % 256], i * 4);
    const source = await sharp(raw, { raw: { width: 120, height: 80, channels: 4 } }).png().toBuffer();
    const edited = await editImageFile(source, { color: SETTINGS });
    expect(edited).toMatchObject({ width: 120, height: 80, format: "png" });
    const alpha = await sharp(edited.data).extractChannel(3).raw().toBuffer();
    expect(alpha.equals(await sharp(source).extractChannel(3).raw().toBuffer())).toBe(true);
  });

  it("JPEG остаётся JPEG; одинаковый вход — байт в байт одинаковый файл", async () => {
    const jpeg = await sharp(ASTRONAUT).jpeg({ quality: 90 }).toBuffer();
    const [first, second] = await Promise.all([editImageFile(jpeg, { color: SETTINGS }), editImageFile(jpeg, { color: SETTINGS })]);
    expect(first.format).toBe("jpeg");
    expect(first.data.equals(second.data)).toBe(true);
  });

  it("повёрнутое фото (EXIF) правится в том виде, в каком его видит человек; кадр и цвет вместе", async () => {
    const stored = await sharp(await sharp(ASTRONAUT).resize(300, 200, { fit: "fill" }).png().toBuffer()).withMetadata({ orientation: 6 }).png().toBuffer();
    expect(await editImageFile(stored, { color: SETTINGS })).toMatchObject({ width: 200, height: 300 });
    expect(await editImageFile(stored, { color: SETTINGS, frame: { left: 10, top: 40, width: 120, height: 150 } })).toMatchObject({ width: 120, height: 150 });
  });

  it("сохранённое совпадает с тем, что экран показал на уменьшенной копии", async () => {
    const photo = await bigPhoto();
    const saved = await rgbOf((await editImageFile(photo, { color: SETTINGS })).data, 400);
    // Экран: превью 400 px той же картинки, правка той же функцией; детали меряются в пикселях файла (1600, в 4 раза крупнее).
    const screen = await rgbOf(photo, 400);
    applyColor(screen, SETTINGS, { unit: 1600, scale: 0.25 });
    expect(meanDiff(saved, screen)).toBeLessThan(2.5);
  });

  it("то же с кадром: экран показывает кадр с правкой так же, как файл", async () => {
    const photo = await bigPhoto();
    const frame = { left: 400, top: 200, width: 800, height: 1000 };
    const saved = await rgbOf((await editImageFile(photo, { color: SETTINGS, frame })).data, 200);
    // Экран правит всю уменьшенную картинку (в 4 раза), а детали меряет длинной стороной будущего кадра.
    const screen = await rgbOf(photo, 400);
    applyColor(screen, SETTINGS, { unit: 1000, scale: 0.25 });
    const shown = await rgbOf(
      await sharp(Buffer.from(screen.data), { raw: { width: 400, height: 400, channels: 3 } }).extract({ left: 100, top: 50, width: 200, height: 250 }).png().toBuffer(),
      200,
    );
    expect(meanDiff(saved, shown)).toBeLessThan(2.5);
  });

  it("неполные настройки — как с нулями в остальных, а не испорченная картинка", async () => {
    const jpeg = await sharp(ASTRONAUT).jpeg({ quality: 90 }).toBuffer();
    const partial = await editImageFile(jpeg, { color: { temperature: -45 } });
    const full = await editImageFile(jpeg, { color: normalizeColor({ temperature: -45 }) });
    expect(partial.data.equals(full.data)).toBe(true);
  });

  it("битый файл — EditImageError", async () => {
    await expect(editImageFile(Buffer.from("not an image"), { color: SETTINGS })).rejects.toBeInstanceOf(EditImageError);
  });
});

describe("сводка для агента", () => {
  it("средние каналы, края яркости и подбор «Авто»", async () => {
    const bluish = await sharp(ASTRONAUT).tint({ r: 120, g: 150, b: 255 }).png().toBuffer();
    const { stats, auto } = await colorSummaryOf(bluish);
    expect(stats.mean.b).toBeGreaterThan(stats.mean.r);
    expect(stats.darkest).toBeLessThan(stats.brightest);
    expect(auto.temperature).toBeGreaterThan(0);
  });
});
