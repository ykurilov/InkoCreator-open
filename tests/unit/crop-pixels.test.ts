import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { faceFrame } from "@server/character-sheets/framing";
import { mainFace } from "@server/character-sheets/face-detection";
import { CropImageError, closeUpFrame, cropImageFile, imageSizeOf } from "@server/crop/pixels";

// Кадрирование (specs/016-image-crop): обрезка без нейросети — пиксели ровно из оригинала, одинаковый вход даёт
// одинаковый файл. Крупный план — по найденному лицу той же раскладкой, что у карты персонажа: лицо целиком,
// макушка и подбородок в кадре. Настоящее лицо — фото астронавта NASA (общественное достояние).

const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");

/** Картинка, где каждый пиксель свой: сдвиг или пересжатие сразу видны. */
async function gradient(width: number, height: number, alpha = false) {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels;
      raw[at] = x % 256;
      raw[at + 1] = y % 256;
      raw[at + 2] = (x * 7 + y * 13) % 256;
      if (alpha) raw[at + 3] = (x + y) % 256;
    }
  }
  return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

const rawOf = async (data: Buffer) => sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

/** Человек на большом фоне: так выглядит фото, где лицо — малая часть кадра. */
async function personOnCanvas(width: number, height: number, left: number, top: number, size = 512) {
  const person = await sharp(ASTRONAUT).resize(size).png().toBuffer();
  return sharp({ create: { width, height, channels: 3, background: "#6d8299" } })
    .composite([{ input: person, left, top }])
    .png()
    .toBuffer();
}

const uprightRgb = async (data: Buffer) => {
  const { data: rgb, info } = await sharp(data).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: rgb, width: info.width, height: info.height };
};

describe("обрезка: пиксели из оригинала", () => {
  it("размер — как у кадра, каждый пиксель — из оригинала, прозрачность цела, PNG остаётся PNG", async () => {
    const source = await gradient(300, 200, true);
    const frame = { left: 37, top: 21, width: 120, height: 90 };
    const cropped = await cropImageFile(source, frame);
    expect(cropped).toMatchObject({ width: 120, height: 90, format: "png" });
    const got = await rawOf(cropped.data);
    const want = await sharp(source).extract(frame).ensureAlpha().raw().toBuffer();
    expect(got.info).toMatchObject({ width: 120, height: 90 });
    expect(got.data.equals(want)).toBe(true);
  });

  it("одинаковый вход — байт в байт одинаковый файл", async () => {
    const source = await gradient(256, 256);
    const frame = { left: 10, top: 20, width: 100, height: 64 };
    const [first, second] = await Promise.all([cropImageFile(source, frame), cropImageFile(source, frame)]);
    expect(first.data.equals(second.data)).toBe(true);
  });

  it("JPEG остаётся JPEG, WEBP становится PNG", async () => {
    const png = await gradient(200, 200);
    const jpeg = await sharp(png).jpeg({ quality: 90 }).toBuffer();
    const webp = await sharp(png).webp({ lossless: true }).toBuffer();
    const frame = { left: 0, top: 0, width: 50, height: 50 };
    expect((await cropImageFile(jpeg, frame)).format).toBe("jpeg");
    expect((await cropImageFile(webp, frame)).format).toBe("png");
  });

  it("повёрнутое фото (EXIF) режется в том виде, в каком его видит человек", async () => {
    // Записано 300×200, а показывается повёрнутым: 200×300.
    const stored = await sharp(await gradient(300, 200)).withMetadata({ orientation: 6 }).png().toBuffer();
    expect(await imageSizeOf(stored)).toEqual({ width: 200, height: 300 });
    const frame = { left: 10, top: 200, width: 150, height: 80 };
    const cropped = await cropImageFile(stored, frame);
    expect(cropped).toMatchObject({ width: 150, height: 80 });
    const want = await sharp(await sharp(stored).rotate().png().toBuffer()).extract(frame).ensureAlpha().raw().toBuffer();
    expect((await rawOf(cropped.data)).data.equals(want)).toBe(true);
  });

  it("кадр за пределами картинки или битый файл — CropImageError", async () => {
    const source = await gradient(100, 100);
    await expect(cropImageFile(source, { left: 50, top: 50, width: 80, height: 20 })).rejects.toBeInstanceOf(CropImageError);
    await expect(cropImageFile(Buffer.from("not an image"), { left: 0, top: 0, width: 20, height: 20 })).rejects.toBeInstanceOf(CropImageError);
  });
});

describe("крупный план по лицу", () => {
  it("раскладка кадра лица берёт заданные пропорции", () => {
    const face = { x: 400, y: 500, width: 320, height: 400, noseX: 560, score: 0.9 };
    for (const aspect of [1, 9 / 16, 16 / 9]) {
      const frame = faceFrame(face, { width: 2000, height: 2000 }, { aspect });
      expect(frame.width / frame.height).toBeCloseTo(aspect, 2);
      expect(face.y - frame.top).toBeGreaterThanOrEqual(face.height * 0.45);
      expect(frame.top + frame.height).toBeGreaterThan(face.y + face.height);
    }
  });

  it("лицо целиком: макушка, подбородок и уши в кадре, лицо крупно", async () => {
    const photo = await personOnCanvas(2400, 1600, 1500, 700);
    const face = (await mainFace(await uprightRgb(photo)))!;
    expect(face).not.toBeNull();
    const frame = (await closeUpFrame(photo, {}))!;
    expect(frame).not.toBeNull();
    expect(frame.width / frame.height).toBeCloseTo(4 / 5, 2);
    // Над лбом — запас на волосы не меньше половины высоты лица, под подбородком — шея.
    expect(face.y - frame.top).toBeGreaterThanOrEqual(face.height * 0.45);
    expect(frame.top + frame.height - (face.y + face.height)).toBeGreaterThan(face.height * 0.25);
    expect(frame.left).toBeLessThan(face.x);
    expect(frame.left + frame.width).toBeGreaterThan(face.x + face.width);
    // Лицо — главное в кадре, фон почти не виден.
    expect(face.height / frame.height).toBeGreaterThan(0.45);

    // В обрезанном лицо находится снова и целиком внутри.
    const cropped = await cropImageFile(photo, frame);
    const again = await mainFace(await uprightRgb(cropped.data));
    expect(again).not.toBeNull();
    expect(again!.y).toBeGreaterThan(cropped.height * 0.15);
    mkdirSync("test-results/shots", { recursive: true });
    writeFileSync("test-results/shots/ykc-crop-close-up.png", cropped.data);
  });

  it("масштаб больше 1 — свободнее, лицо всё равно целиком; пропорции 1:1", async () => {
    const photo = await personOnCanvas(2400, 1600, 900, 500);
    const tight = (await closeUpFrame(photo, { aspect: 1 }))!;
    const loose = (await closeUpFrame(photo, { aspect: 1, zoom: 1.8 }))!;
    expect(tight.width / tight.height).toBeCloseTo(1, 2);
    expect(loose.width).toBeGreaterThan(tight.width * 1.6);
    expect(loose.top).toBeLessThanOrEqual(tight.top);
    expect(loose.top + loose.height).toBeGreaterThanOrEqual(tight.top + tight.height);
  });

  it("голова у верхнего края: кадр не выходит за фото, верх фото в кадре", async () => {
    // Фон над головой срезан: места на волосы до края нет.
    const person = await sharp(ASTRONAUT).resize(512).toBuffer({ resolveWithObject: true });
    const cut = await sharp(person.data).extract({ left: 0, top: 70, width: 512, height: person.info.height - 70 }).png().toBuffer();
    const photo = await sharp({ create: { width: 1600, height: 1600, channels: 3, background: "#6d8299" } })
      .composite([{ input: cut, left: 500, top: 0 }])
      .png()
      .toBuffer();
    const face = (await mainFace(await uprightRgb(photo)))!;
    expect(face.y).toBeLessThan(face.height * 0.5);
    const frame = (await closeUpFrame(photo, {}))!;
    expect(frame.top).toBe(0);
    expect(frame.top + frame.height).toBeGreaterThan(face.y + face.height);
    expect(frame.left + frame.width).toBeLessThanOrEqual(1600);
  });

  it("лица нет — null", async () => {
    expect(await closeUpFrame(await gradient(400, 300), {})).toBeNull();
  });

  it("одинаковое фото — одинаковый кадр", async () => {
    const photo = await personOnCanvas(1800, 1200, 600, 400);
    expect(await closeUpFrame(photo, {})).toEqual(await closeUpFrame(photo, {}));
  });
});
