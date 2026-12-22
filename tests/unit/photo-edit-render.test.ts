import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { EditImageError, editImageFile } from "@server/image-edit/pixels";
import { compileRecipe } from "@shared/photo-edit/compile";
import { renderImage } from "@shared/photo-edit/pixel";
import type { Pixels } from "@shared/photo-edit/pixels";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

// Сохранение правки по рецепту на сервере (specs/018-image-lightroom): файл считается в общем пуле потоков полосами
// и совпадает с эталоном пиксель в пиксель; JPEG остаётся JPEG, прозрачность и поворот из EXIF сохраняются.

const RECIPE: EditRecipe = normalizeRecipe({
  v: 2,
  global: { exposure: 30, shadows: 40, highlights: -30, temperature: 20, clarity: 25, texture: 20, sharpness: 40, noiseReduction: 20, colorNoiseReduction: 30, vignette: -30, grain: 20, dehaze: 15 },
  curve: { rgb: [[0, 10], [128, 140], [255, 250]] },
  mixer: { blue: { sat: -30 } },
  grading: { shadows: { hue: 200, sat: 20 } },
});

/** Картинка с деталями и плавными переходами; alpha — полупрозрачная полоса слева. */
async function picture(width: number, height: number, alpha = false) {
  const channels = alpha ? 4 : 3;
  const data = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels;
      data[i] = (x * 255) / width;
      data[i + 1] = 90 + 60 * Math.sin(x / 7) * Math.sin(y / 9);
      data[i + 2] = (y * 255) / height;
      if (alpha) data[i + 3] = x < width / 4 ? 90 : 255;
    }
  return { data, raw: { width, height, channels } as const };
}

const rawOf = async (file: Buffer): Promise<Pixels> => {
  const { data, info } = await sharp(file).rotate().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data), width: info.width, height: info.height, channels: info.channels as 3 | 4 };
};
const reference = async (file: Buffer, frame?: { left: number; top: number; width: number; height: number }) =>
  renderImage(await rawOf(file), compileRecipe(RECIPE), frame ? { frame } : {});
const same = (a: Pixels, b: Pixels) => {
  expect([a.width, a.height, a.channels]).toEqual([b.width, b.height, b.channels]);
  expect(Buffer.from(a.data).equals(Buffer.from(b.data))).toBe(true);
};

describe("сохранение по рецепту", () => {
  it("PNG с прозрачностью: пиксели как у эталона, прозрачность цела; высокая картинка делится на полосы", async () => {
    const { data, raw } = await picture(300, 700, true);
    const png = await sharp(data, { raw }).png().toBuffer();
    const out = await editImageFile(png, { recipe: RECIPE });
    expect(out).toMatchObject({ format: "png", width: 300, height: 700 });
    const result = await rawOf(out.data);
    same(result, await reference(png));
    expect(result.data[3]).toBe(90);
  });

  it("кадр: размер кадра, пиксели — окно эталона по всей картинке", async () => {
    const { data, raw } = await picture(320, 240);
    const png = await sharp(data, { raw }).png().toBuffer();
    const frame = { left: 30, top: 20, width: 200, height: 150 };
    const out = await editImageFile(png, { recipe: RECIPE, frame });
    expect(out).toMatchObject({ width: 200, height: 150 });
    same(await rawOf(out.data), await reference(png, frame));
    await expect(editImageFile(png, { recipe: RECIPE, frame: { left: 300, top: 0, width: 100, height: 10 } })).rejects.toBeInstanceOf(EditImageError);
  });

  it("JPEG остаётся JPEG; поворот из EXIF — как видит человек", async () => {
    const { data, raw } = await picture(200, 120);
    const turned = await sharp(data, { raw }).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
    const out = await editImageFile(turned, { recipe: RECIPE });
    expect(out).toMatchObject({ format: "jpeg", width: 120, height: 200 });
  });

  it("несколько сохранений разом — каждое как эталон, результат повторяется", async () => {
    const files = await Promise.all([1, 2, 3].map(async (k) => {
      const { data, raw } = await picture(260 + k * 10, 300);
      return sharp(data, { raw }).png().toBuffer();
    }));
    const outs = await Promise.all(files.map((file) => editImageFile(file, { recipe: RECIPE })));
    for (const [i, out] of outs.entries()) same(await rawOf(out.data), await reference(files[i]!));
    const again = await editImageFile(files[0]!, { recipe: RECIPE });
    expect(again.data.equals(outs[0]!.data)).toBe(true);
  });

  it("не картинка — понятная ошибка", async () => {
    await expect(editImageFile(Buffer.from("не картинка"), { recipe: RECIPE })).rejects.toBeInstanceOf(EditImageError);
  });
});
