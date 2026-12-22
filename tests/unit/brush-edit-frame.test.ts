import sharp, { type Sharp } from "sharp";
import { describe, expect, it } from "vitest";
import { composeEditFile, editFrameOf, editInputsOf, sourceFrameOf } from "@server/brush-edit/files";

// Пропорции правки кистью: у моделей пять пропорций (1:1, 3:4, 4:3, 9:16, 16:9), а оригинал бывает любым —
// «Авто» даёт 2:3 и 3:2, кадрирование — что угодно. Модель, получив оригинал 3:2 и размер 4:3, сама кадрирует
// (срезает бока или верх и низ — прод 12.12.2026), поэтому оригинал уходит вписанным в рамку пропорции запуска,
// а из ответа вырезается место оригинала.

const W = 300;
const H = 200;

/** Горизонтальные полосы: сдвиг или растяжение по высоте сразу видны. */
async function stripes(width: number, height: number): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = (y * 7) % 256;
      data[i + 1] = (x * 3) % 256;
      data[i + 2] = Math.floor(y / 10) % 2 ? 230 : 20;
    }
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

const decode = (uri: string) => sharp(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"));
const rawOf = async (image: Buffer | Sharp) => (Buffer.isBuffer(image) ? sharp(image) : image).removeAlpha().raw().toBuffer({ resolveWithObject: true });

async function maskPng(width: number, height: number, x0: number, y0: number, x1: number, y1: number): Promise<Buffer> {
  const data = Buffer.alloc(width * height);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[y * width + x] = 255;
  return sharp(data, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

/** Средняя разница каналов в прямоугольнике двух картинок одного размера. */
function meanDiff(a: Buffer, b: Buffer, width: number, rect: { x0: number; y0: number; x1: number; y1: number }): number {
  let sum = 0;
  let n = 0;
  for (let y = rect.y0; y < rect.y1; y++)
    for (let x = rect.x0; x < rect.x1; x++)
      for (let c = 0; c < 3; c++) {
        const i = (y * width + x) * 3 + c;
        sum += Math.abs(a[i]! - b[i]!);
        n++;
      }
  return sum / n;
}

describe("рамка правки", () => {
  it("оригинал вписан в пропорцию запуска по центру, ничего не срезано", () => {
    expect(editFrameOf({ width: 2496, height: 1664 }, "4:3")).toEqual({ width: 2496, height: 1872, left: 0, top: 104 });
    expect(editFrameOf({ width: 832, height: 1248 }, "3:4")).toEqual({ width: 936, height: 1248, left: 52, top: 0 });
  });

  it("пропорция совпадает — рамка и есть оригинал", () => {
    expect(editFrameOf({ width: 1024, height: 768 }, "4:3")).toEqual({ width: 1024, height: 768, left: 0, top: 0 });
  });
});

describe("входы модели в рамке запуска", () => {
  it("оригинал 3:2 при запуске 4:3: обе картинки 4:3, в середине — оригинал без искажений", async () => {
    const original = await stripes(W, H);
    const { references } = await editInputsOf(original, await maskPng(W, H, 100, 60, 200, 140), undefined, { aspect: "4:3" });
    expect(references).toHaveLength(2);
    for (const uri of references) {
      const meta = await decode(uri).metadata();
      expect(meta.width! / meta.height!).toBeCloseTo(4 / 3, 2);
    }
    const sent = await rawOf(decode(references[0]!));
    expect([sent.info.width, sent.info.height]).toEqual([300, 225]);
    // Место оригинала в рамке — сам оригинал (WEBP 92 — почти без потерь).
    const at = async (top: number) =>
      meanDiff((await rawOf(sharp(sent.data, { raw: { width: 300, height: 225, channels: 3 } }).extract({ left: 0, top, width: W, height: H }).png())).data, (await rawOf(original)).data, W, { x0: 0, y0: 0, x1: W, y1: H });
    // На своём месте — почти без потерь (WEBP 92 на резких полосах), на три строки ниже — заметно хуже.
    const aligned = await at(12);
    expect(aligned).toBeLessThan(10);
    expect(await at(15)).toBeGreaterThan(aligned * 2);
  });

  it("без выделения — одна картинка, тоже в рамке запуска", async () => {
    const { references } = await editInputsOf(await stripes(W, H), await maskPng(W, H, 0, 0, W, H), undefined, { whole: true, aspect: "3:4" });
    expect(references).toHaveLength(1);
    const meta = await decode(references[0]!).metadata();
    expect(meta.width! / meta.height!).toBeCloseTo(3 / 4, 2);
  });

  it("пометка — только на месте оригинала: поля рамки не красные", async () => {
    // Закрашено всё до нижнего края: продолжение края в поле не должно тянуть за собой пометку.
    const { references } = await editInputsOf(await stripes(W, H), await maskPng(W, H, 0, 100, W, H), undefined, { aspect: "4:3" });
    const [plain, marked] = await Promise.all(references.map((uri) => rawOf(decode(uri))));
    // Нижнее поле (строки 213…224) у обеих картинок одинаковое.
    expect(meanDiff(plain!.data, marked!.data, 300, { x0: 0, y0: 214, x1: 300, y1: 225 })).toBeLessThan(4);
    // А закрашенное — заметно другое.
    expect(meanDiff(plain!.data, marked!.data, 300, { x0: 0, y0: 150, x1: 300, y1: 200 })).toBeGreaterThan(10);
  });
});

describe("ответ модели — обратно в кадр оригинала", () => {
  it("ответ 4:3 у оригинала 3:2: вырезается середина, пропорции оригинала", async () => {
    const out = await sourceFrameOf(await stripes(600, 450), { width: W, height: H });
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height]).toEqual([600, 400]);
  });

  it("ответ уже в пропорциях оригинала — без изменений", async () => {
    const answer = await stripes(600, 400);
    expect(await sourceFrameOf(answer, { width: W, height: H })).toBe(answer);
  });

  it("склейка: ответ в рамке 4:3 ложится на оригинал 3:2 без растяжения", async () => {
    const original = await stripes(W, H);
    // Модель вернула рамку как получила (в два раза крупнее): оригинал по центру, сверху и снизу поля.
    // sharp меняет размер до полей, в какой бы последовательности их ни написать: поля и размер — двумя шагами.
    const padded = await sharp(original).extend({ top: 12, bottom: 13, left: 0, right: 0, extendWith: "copy" }).png().toBuffer();
    const framed = await sharp(padded).resize(600, 450).png().toBuffer();
    const out = await composeEditFile(framed, original, await maskPng(W, H, 60, 40, 240, 160));
    const [a, b] = await Promise.all([rawOf(out), rawOf(original)]);
    expect([a.info.width, a.info.height]).toEqual([W, H]);
    // Внутри выделения — тот же рисунок, а не сдвинутые полосы.
    expect(meanDiff(a.data, b.data, W, { x0: 80, y0: 60, x1: 220, y1: 140 })).toBeLessThan(8);
  });
});
