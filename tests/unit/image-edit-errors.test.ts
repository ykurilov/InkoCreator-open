import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

vi.mock("@server/image-edit/render", () => ({
  renderRecipe: vi.fn(async () => {
    throw new Error("Worker thread terminated unexpectedly");
  }),
}));

import { EditImageError, editImageFile } from "@server/image-edit/pixels";

const RECIPE: EditRecipe = normalizeRecipe({
  v: 2,
  global: { exposure: 25 },
});

describe("editImageFile: разделение ошибок входа и системных сбоев worker/encode", () => {
  it("Audit12 Task6: падение worker-потока renderRecipe пробрасывается как обычная ошибка (не EditImageError)", async () => {
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#4477aa" } }).png().toBuffer();

    const caught = await editImageFile(png, { recipe: RECIPE }).catch((e) => e);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(EditImageError);
    expect((caught as Error).message).toMatch(/Worker thread terminated/i);
  });

  it("битый файл по-прежнему даёт EditImageError", async () => {
    await expect(editImageFile(Buffer.from("broken-bytes"), { recipe: RECIPE })).rejects.toBeInstanceOf(EditImageError);
  });

  it("Audit13 Task7: обрезанное тело PNG с целым заголовком в ветке без color/recipe даёт EditImageError (422, без повторов)", async () => {
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) % 256;
    const png = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer();
    // Оставляем целый заголовок (IHDR + часть IDAT), но обрезаем тело
    const truncatedPng = png.subarray(0, Math.min(png.length - 16, Math.floor(png.length / 2)));

    await expect(
      editImageFile(truncatedPng, { frame: { left: 0, top: 0, width: 32, height: 32 } }),
    ).rejects.toBeInstanceOf(EditImageError);
  });

  it("Audit13 Task7: обрезанное тело JPEG с целым заголовком в ветке без color/recipe даёт EditImageError", async () => {
    const raw = Buffer.alloc(64 * 64 * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 53) % 256;
    const jpeg = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
    const truncatedJpeg = jpeg.subarray(0, Math.floor(jpeg.length / 2));

    await expect(
      editImageFile(truncatedJpeg, { frame: { left: 0, top: 0, width: 32, height: 32 } }),
    ).rejects.toBeInstanceOf(EditImageError);
  });
});
