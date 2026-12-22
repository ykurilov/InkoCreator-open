import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { composeEdit, distanceToArea, editMargins, grownArea, markedCopy, type Rgba } from "@server/brush-edit/pixels";
import { composeEditFile, editInputsOf, normalizeMask } from "@server/brush-edit/files";

// Пиксели «Править кистью» (specs/015-brush-edit): склейка, плотная маска, копия с пометкой.

const W = 200;
const H = 120;

/** Шум: соседние точки разные, любая подмена видна. */
function noise(width: number, height: number, seed: number): Rgba {
  const data = new Uint8Array(width * height * 4);
  // xorshift32, старшие биты: у младших битов простого генератора короткий период, и «разные» шумы почти совпадали.
  let s = seed * 2654435761 || 1;
  for (let i = 0; i < data.length; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    data[i] = i % 4 === 3 ? 255 : (s >>> 24) & 0xff;
  }
  return { data, width, height };
}

/** Тот же шум в диапазоне 0..top: запас сверху, чтобы прибавка тона не упиралась в 255. */
function scaled(image: Rgba, top: number): Rgba {
  return { ...image, data: Uint8Array.from(image.data, (v, i) => (i % 4 === 3 ? v : Math.round((v * top) / 255))) };
}

/** Закрашенный прямоугольник: 1 — править. */
function rectMask(width: number, height: number, x0: number, y0: number, x1: number, y1: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) mask[y * width + x] = 1;
  return mask;
}

const pixel = (image: Rgba, i: number) => Array.from(image.data.slice(i * 4, i * 4 + 4));

describe("расстояние до области", () => {
  it("0 внутри, растёт снаружи примерно как евклидово", () => {
    const mask = rectMask(W, H, 50, 50, 60, 60);
    const d = distanceToArea(mask, W, H);
    expect(d[55 * W + 55]).toBe(0);
    expect(d[55 * W + 70]).toBeCloseTo(11, 0);
    expect(d[55 * W + 40]).toBeCloseTo(10, 0);
    const diagonal = d[(60 + 9) * W + (60 + 9)]!;
    expect(diagonal).toBeGreaterThan(11);
    expect(diagonal).toBeLessThan(14.5);
  });
});

describe("склейка", () => {
  // Модель перерисовала кадр на 20 светлее: снаружи закрашенного — тот же рисунок, внутри — новый.
  const original = scaled(noise(W, H, 1), 200);
  const mask = rectMask(W, H, 80, 40, 120, 80);
  const { margin, feather } = editMargins(W, H);
  const d = distanceToArea(mask, W, H);
  const fresh = scaled(noise(W, H, 2), 200);
  const model = { ...original, data: Uint8Array.from(original.data) };
  for (let i = 0; i < W * H; i++) {
    for (let c = 0; c < 3; c++) model.data[i * 4 + c] = (d[i]! <= margin ? fresh : original).data[i * 4 + c]! + 20;
  }
  // Без роста области: у края закрашенного рисунок модели резко сменяется — рост проверяется ниже отдельно.
  const composed = composeEdit(original, model, mask, { grow: false });

  it("снаружи области с запасом и краем — пиксель в пиксель оригинал", () => {
    const other = composeEdit(original, noise(W, H, 2), mask);
    let changedOutside = 0;
    for (let i = 0; i < W * H; i++) {
      if (d[i]! <= margin + feather) continue;
      if (pixel(other, i).join() !== pixel(original, i).join()) changedOutside++;
      if (pixel(composed, i).join() !== pixel(original, i).join()) changedOutside++;
    }
    expect(changedOutside).toBe(0);
  });

  it("внутри закрашенного и запаса — рисунок модели, тон подогнан к оригиналу у шва", () => {
    for (let i = 0; i < W * H; i++) {
      if (d[i]! > margin) continue;
      const m = pixel(model, i);
      expect(pixel(composed, i)).toEqual([m[0]! - 20, m[1]! - 20, m[2]! - 20, m[3]]);
    }
  });

  it("на краю — смесь: между оригиналом и моделью с поправкой тона", () => {
    const y = 60;
    const x = 120 + margin + Math.round(feather / 2);
    const i = y * W + x;
    const [c, o, m] = [pixel(composed, i)[0]!, pixel(original, i)[0]!, pixel(model, i)[0]! - 20];
    expect(c).toBeGreaterThanOrEqual(Math.min(o, m));
    expect(c).toBeLessThanOrEqual(Math.max(o, m));
  });

  it("одинаковые входы — одинаковый результат", () => {
    expect(Array.from(composeEdit(original, model, mask, { grow: false }).data)).toEqual(Array.from(composed.data));
  });

  it("запас небольшой: несколько пикселей, не больше 1 % стороны + 4", () => {
    expect(margin).toBeGreaterThanOrEqual(4);
    expect(margin).toBeLessThanOrEqual(Math.max(4, Math.round(Math.min(W, H) * 0.01)) + 1);
  });
});

describe("шов без ореола: модель перерисовала кадр светлее и чуть сдвинула", () => {
  // Стена и стол с мелким рисунком, между ними наклонная кромка (край подоконника) через закрашенный овал.
  // Модели (особенно GPT) возвращают весь кадр со сдвигом тона и на пару пикселей смещённым.
  const SW = 320;
  const SH = 240;
  const edgeAt = (x: number) => 100 + x * 0.15;
  function scene(shiftY: number, tone: number): Rgba {
    const data = new Uint8Array(SW * SH * 4);
    for (let y = 0; y < SH; y++)
      for (let x = 0; x < SW; x++) {
        const yy = y - shiftY;
        const pattern = 12 * Math.sin(x * 0.7) * Math.sin(yy * 0.9);
        const base = yy < edgeAt(x) ? 170 : 90;
        const v = Math.round(base + pattern + x / 10 + tone);
        data.set([v, v - 10, v - 25, 255], (y * SW + x) * 4);
      }
    return { data, width: SW, height: SH };
  }
  const mask = new Uint8Array(SW * SH);
  for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) if (((x - 160) / 70) ** 2 + ((y - 120) / 60) ** 2 <= 1) mask[y * SW + x] = 1;
  const original = scene(0, 0);
  const { margin, feather } = editMargins(SW, SH);
  const d = distanceToArea(mask, SW, SH);

  /** Средняя разница со склейкой по точкам у шва (снаружи закрашенного, где ещё целиком модель или край). */
  function seamGap(composed: Rgba, near: (x: number, y: number) => boolean): number {
    let sum = 0;
    let count = 0;
    for (let y = 0; y < SH; y++)
      for (let x = 0; x < SW; x++) {
        const i = y * SW + x;
        if (d[i]! === 0 || d[i]! > margin + feather || !near(x, y)) continue;
        for (let c = 0; c < 3; c++) sum += Math.abs(composed.data[i * 4 + c]! - original.data[i * 4 + c]!);
        count += 3;
      }
    return sum / count;
  }

  for (const grow of [true, false]) {
    it(`тон модели светлее на 25 — у шва нет ступеньки (${grow ? "правка" : "«Убрать»"})`, () => {
      const composed = composeEdit(original, scene(0, 25), mask, { grow });
      expect(seamGap(composed, () => true)).toBeLessThan(3);
    });

    it(`кадр модели сдвинут на 2 px — кромка у шва без излома (${grow ? "правка" : "«Убрать»"})`, () => {
      const composed = composeEdit(original, scene(2, 15), mask, { grow });
      expect(seamGap(composed, (x, y) => Math.abs(y - edgeAt(x)) <= 4)).toBeLessThan(6);
      // Правка может дорасти по сдвинутой кромке (модель её «изменила») — снаружи считаем от выросшей области.
      const model = scene(2, 15);
      const area = distanceToArea(grow ? grownArea(original, model, mask) : mask, SW, SH);
      let outside = 0;
      for (let i = 0; i < SW * SH; i++) if (area[i]! > margin + feather && pixel(composed, i).join() !== pixel(original, i).join()) outside++;
      expect(outside).toBe(0);
    });
  }
});

describe("умная склейка: предмет, вылезший за закрашенное, не обрезается", () => {
  // Плавный фон (как стена или стол) и «модель» — тот же фон с предметом, который выше закрашенного на 20 px,
  // плюс редкий мелкий дрейф по кадру вдали от области.
  const SW = 240;
  const SH = 200;
  function smooth(): Rgba {
    const data = new Uint8Array(SW * SH * 4);
    for (let y = 0; y < SH; y++)
      for (let x = 0; x < SW; x++) {
        const i = (y * SW + x) * 4;
        data.set([100 + Math.round(x / 4), 120 + Math.round(y / 5), 140, 255], i);
      }
    return { data, width: SW, height: SH };
  }
  const paint = (image: Rgba, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
    const copy = { ...image, data: Uint8Array.from(image.data) };
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) copy.data.set([...rgb, 255], (y * SW + x) * 4);
    return copy;
  };
  const original = smooth();
  const mask = rectMask(SW, SH, 80, 80, 140, 160);
  // Предмет: от y = 60 (на 20 px выше маски) до 150, по ширине внутри маски.
  let model = paint(original, 95, 60, 125, 150, [250, 160, 20]);
  // Дрейф: отдельные пятнышки 2 × 2 далеко от области.
  for (const [x, y] of [[10, 10], [220, 20], [30, 180], [200, 170]] as const) model = paint(model, x, y, x + 2, y + 2, [0, 0, 0]);
  const { margin, feather } = editMargins(SW, SH);

  it("область дорастает до вылезшей части предмета", () => {
    const area = grownArea(original, model, mask);
    for (let y = 60; y < 80; y++) for (let x = 95; x < 125; x++) expect(area[y * SW + x]).toBe(1);
  });

  it("«Убрать»: область не растёт — вылезшая за выделение часть остаётся из оригинала", () => {
    const composed = composeEdit(original, model, mask, { grow: false });
    for (let y = 60; y < 80 - margin - feather - 1; y++) for (let x = 95; x < 125; x++) expect(pixel(composed, y * SW + x)).toEqual(pixel(original, y * SW + x));
  });

  it("предмет целиком из модели, дрейф вдали — из оригинала, за швом выросшей области — оригинал", () => {
    const composed = composeEdit(original, model, mask);
    for (let y = 60; y < 150; y++) for (let x = 95; x < 125; x++) expect(pixel(composed, y * SW + x)).toEqual(pixel(model, y * SW + x));
    for (const [x, y] of [[10, 10], [220, 20], [30, 180], [200, 170]] as const) expect(pixel(composed, y * SW + x)).toEqual(pixel(original, y * SW + x));
    const d = distanceToArea(grownArea(original, model, mask), SW, SH);
    let changed = 0;
    for (let i = 0; i < SW * SH; i++) if (d[i]! > margin + feather && pixel(composed, i).join() !== pixel(original, i).join()) changed++;
    expect(changed).toBe(0);
  });

  it("изменение рядом, но не примыкающее к области, не присоединяется", () => {
    const apart = paint(original, 160, 100, 170, 110, [0, 0, 0]);
    const area = grownArea(original, apart, mask);
    expect(area[105 * SW + 165]).toBe(0);
  });

  it("рост ограничен: дальше предела от закрашенного — оригинал", () => {
    const tall = paint(original, 95, 0, 125, 150, [250, 160, 20]);
    const area = grownArea(original, tall, mask);
    const toMask = distanceToArea(mask, SW, SH);
    const limit = Math.max(...Array.from(toMask).filter((_, i) => area[i] === 1));
    expect(limit).toBeGreaterThan(10);
    expect(limit).toBeLessThanOrEqual(editMargins(SW, SH).grow + 1);
    expect(area[2 * SW + 110]).toBe(0);
  });

  it("модель перерисовала весь кадр — область не растёт (это не вылезший предмет)", () => {
    const area = grownArea(noise(SW, SH, 1), noise(SW, SH, 2), mask);
    expect(area.reduce((a, b) => a + b, 0)).toBe(mask.reduce((a, b) => a + b, 0));
  });
});

describe("копия с пометкой", () => {
  it("снаружи — оригинал, внутри — заметно краснее", () => {
    const original = noise(W, H, 3);
    const mask = rectMask(W, H, 80, 40, 120, 80);
    const marked = markedCopy(original, mask);
    expect(pixel(marked, 10 * W + 10)).toEqual(pixel(original, 10 * W + 10));
    let redder = 0;
    let inside = 0;
    for (let i = 0; i < W * H; i++) {
      if (!mask[i]) continue;
      inside++;
      const [r, g] = pixel(marked, i);
      const [or, og] = pixel(original, i);
      if (r! >= or! && g! <= og! && (r! > or! || g! < og!)) redder++;
    }
    expect(redder / inside).toBeGreaterThan(0.95);
  });
});

describe("файлы", () => {
  const png = (image: Rgba) => sharp(Buffer.from(image.data), { raw: { width: image.width, height: image.height, channels: 4 } }).png().toBuffer();
  const maskPng = (width: number, height: number, mask: Uint8Array) =>
    sharp(Buffer.from(Uint8Array.from(mask, (v) => (v ? 255 : 0))), { raw: { width, height, channels: 1 } }).png().toBuffer();

  it("маска приводится к размеру оригинала и к двум цветам; пустая — null", async () => {
    const small = await maskPng(100, 60, rectMask(100, 60, 40, 20, 60, 40));
    const normalized = await normalizeMask(small, W, H);
    expect(normalized).not.toBeNull();
    const meta = await sharp(normalized!).metadata();
    expect([meta.width, meta.height]).toEqual([W, H]);
    const raw = await sharp(normalized!).greyscale().raw().toBuffer();
    expect(new Set(raw).size).toBeLessThanOrEqual(2);
    expect(raw[60 * W + 100]).toBe(255);
    expect(await normalizeMask(await maskPng(100, 60, new Uint8Array(6000)), W, H)).toBeNull();
  });

  it("маска с экрана больше предела по пикселям, как у картинок от людей, — исключение: маленький файл не раздувается в память", async () => {
    // 8000 × 6000 = 48 Мп одного цвета: файл в килобайты, а раскрытый — десятки мегабайт.
    const huge = await sharp(Buffer.alloc(8000 * 6000, 255), { raw: { width: 8000, height: 6000, channels: 1 } }).png().toBuffer();
    expect(huge.length).toBeLessThan(1_000_000);
    await expect(normalizeMask(huge, W, H)).rejects.toThrow(/pixel limit/);
  });

  it("склейка файла: результат другого размера приводится к оригиналу, снаружи — оригинал", async () => {
    const original = noise(W, H, 5);
    const mask = rectMask(W, H, 80, 40, 120, 80);
    const modelOut = await png(noise(W * 2, H * 2, 6));
    const out = await composeEditFile(modelOut, await png(original), await maskPng(W, H, mask));
    const { data, info } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([W, H]);
    const d = distanceToArea(mask, W, H);
    const { margin, feather } = editMargins(W, H);
    let changed = 0;
    for (let i = 0; i < W * H; i++) {
      if (d[i]! <= margin + feather) continue;
      for (let c = 0; c < 4; c++) if (data[i * 4 + c] !== original.data[i * 4 + c]) changed++;
    }
    expect(changed).toBe(0);
  });

  it("входы модели: оригинал и копия с пометкой того же размера", async () => {
    const original = await png(noise(W, H, 7));
    const mask = await maskPng(W, H, rectMask(W, H, 80, 40, 120, 80));
    const forMarked = await editInputsOf(original, mask);
    expect(forMarked.references).toHaveLength(2);
    const [a, b] = await Promise.all(forMarked.references.map((uri) => sharp(Buffer.from(uri.split(",")[1]!, "base64")).metadata()));
    expect([a!.width, a!.height]).toEqual([b!.width, b!.height]);
  });
});
