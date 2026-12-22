import { mkdirSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { detectFaces } from "@server/character-sheets/face-detection";
import { composeCharacterSheet, faceGrid, SHEET_LAYOUT, SheetPhotoError } from "@server/character-sheets/layout";

// Карта персонажа: сборка из настоящих фото без генерации. Слева четыре лица
// сеткой 2×2, справа фото в рост или по пояс, белые поля и промежутки. Кадры — по найденному лицу; лица нет (рисованные
// фото ниже) — по самому заметному месту кадра. Настоящее лицо — фото астронавта NASA (общественное достояние).

const SKIN = { r: 224, g: 172, b: 140 };

/** Рисованное «лицо» на цветном фоне: голова овалом, глаза сдвинуты по ракурсу. `faceX` — центр головы по ширине. */
function face(width: number, height: number, background: string, turn: number, faceX = width / 2) {
  const cy = height * 0.45;
  const rx = Math.min(width, height) * 0.22;
  const eye = (dx: number) => `<circle cx="${faceX + dx + turn * rx * 0.35}" cy="${cy - rx * 0.15}" r="${rx * 0.09}" fill="#2a1d18"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="${background}"/>
    <ellipse cx="${faceX}" cy="${cy - rx * 0.75}" rx="${rx * 1.05}" ry="${rx * 0.6}" fill="#3b2a20"/>
    <ellipse cx="${faceX}" cy="${cy}" rx="${rx}" ry="${rx * 1.3}" fill="rgb(${SKIN.r},${SKIN.g},${SKIN.b})"/>
    ${eye(-rx * 0.38)}${eye(rx * 0.38)}
    <path d="M ${faceX - rx * 0.3 + turn * rx * 0.3} ${cy + rx * 0.55} q ${rx * 0.3} ${rx * 0.2} ${rx * 0.6} 0" stroke="#8a4a3a" stroke-width="${rx * 0.06}" fill="none"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Рисованная фигура по пояс: голова и плечи в рубашке. */
function body(width: number, height: number) {
  const cx = width / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#9aa3ad"/>
    <rect x="${cx - width * 0.32}" y="${height * 0.42}" width="${width * 0.64}" height="${height * 0.6}" rx="${width * 0.12}" fill="#1f3550"/>
    <ellipse cx="${cx}" cy="${height * 0.28}" rx="${width * 0.14}" ry="${width * 0.18}" fill="rgb(${SKIN.r},${SKIN.g},${SKIN.b})"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const BACKGROUNDS = [
  { css: "#5b7fa6", rgb: { r: 91, g: 127, b: 166 } },
  { css: "#6f9a6a", rgb: { r: 111, g: 154, b: 106 } },
  { css: "#a6735b", rgb: { r: 166, g: 115, b: 91 } },
  { css: "#7d6aa0", rgb: { r: 125, g: 106, b: 160 } },
];

async function pixels(data: Buffer) {
  const { data: raw, info } = await sharp(data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return (x: number, y: number) => {
    const at = (Math.round(y) * info.width + Math.round(x)) * 3;
    return { r: raw[at]!, g: raw[at + 1]!, b: raw[at + 2]! };
  };
}

const near = (actual: { r: number; g: number; b: number }, expected: { r: number; g: number; b: number }, tolerance = 14) =>
  Math.abs(actual.r - expected.r) <= tolerance && Math.abs(actual.g - expected.g) <= tolerance && Math.abs(actual.b - expected.b) <= tolerance;

const WHITE = { r: 255, g: 255, b: 255 };

async function samplePhotos() {
  return {
    faces: await Promise.all([
      face(1200, 1600, BACKGROUNDS[0]!.css, 0),
      face(1200, 1600, BACKGROUNDS[1]!.css, -1),
      face(1200, 1600, BACKGROUNDS[2]!.css, 1),
      // Широкий кадр, голова у левого края: обрезка должна найти её, а не взять середину.
      face(2000, 1000, BACKGROUNDS[3]!.css, 0.5, 380),
    ]),
    body: await body(1000, 1500),
  };
}

describe("карта персонажа: раскладка", () => {
  it("четыре лица сеткой 2×2 слева, фото по пояс справа, белые поля; размер в пределе референса", async () => {
    const sheet = await composeCharacterSheet(await samplePhotos());
    mkdirSync("test-results/shots", { recursive: true });
    writeFileSync("test-results/shots/ykc-character-sheet.png", sheet.data);

    const { margin, gap, face: cell, body: panel } = SHEET_LAYOUT;
    expect(sheet).toMatchObject({ width: SHEET_LAYOUT.width, height: SHEET_LAYOUT.height });
    expect(await sharp(sheet.data).metadata()).toMatchObject({ width: SHEET_LAYOUT.width, height: SHEET_LAYOUT.height });
    expect(Math.max(SHEET_LAYOUT.maxWidth, SHEET_LAYOUT.height)).toBeLessThanOrEqual(2048);
    expect(SHEET_LAYOUT.width).toBe(margin * 2 + cell.width * 2 + gap * 2 + panel.width);
    expect(SHEET_LAYOUT.height).toBe(margin * 2 + panel.height);
    expect(panel.height).toBe(cell.height * 2 + gap);

    const at = await pixels(sheet.data);
    // Поля и промежутки белые.
    for (const [x, y] of [
      [margin / 2, margin / 2],
      [SHEET_LAYOUT.width - margin / 2, SHEET_LAYOUT.height - margin / 2],
      [margin + cell.width + gap / 2, margin + cell.height / 2],
      [margin + cell.width / 2, margin + cell.height + gap / 2],
      [margin + cell.width * 2 + gap * 1.5, SHEET_LAYOUT.height / 2],
    ] as const) {
      expect(at(x, y), `${x},${y}`).toEqual(WHITE);
    }

    // Лица по порядку: фон ячейки — фон своего фото, в середине ячейки — лицо.
    for (const [index, background] of BACKGROUNDS.entries()) {
      const left = margin + (index % 2) * (cell.width + gap);
      const top = margin + Math.floor(index / 2) * (cell.height + gap);
      expect(near(at(left + 8, top + cell.height - 8), background.rgb), `фон лица ${index + 1}`).toBe(true);
      expect(near(at(left + cell.width / 2, top + cell.height / 2), SKIN, 24), `лицо ${index + 1} в середине`).toBe(true);
    }

    // Фото по пояс справа: голова в верхней части, рубашка ниже.
    const bodyLeft = margin + cell.width * 2 + gap * 2;
    expect(near(at(bodyLeft + panel.width / 2, margin + panel.height * 0.28), SKIN, 24)).toBe(true);
    expect(near(at(bodyLeft + panel.width / 2, margin + panel.height * 0.8), { r: 31, g: 53, b: 80 })).toBe(true);
  });

  it("одни и те же фото — байт в байт та же карта", async () => {
    const photos = await samplePhotos();
    const [first, second] = await Promise.all([composeCharacterSheet(photos), composeCharacterSheet(photos)]);
    expect(first.data.equals(second.data)).toBe(true);
  });

  it("битое фото или фото больше предела пикселей — SheetPhotoError с местом фото во входе", async () => {
    const { faces, body: whole } = await samplePhotos();
    const broken = composeCharacterSheet({ faces, body: Buffer.from("not an image") });
    await expect(broken).rejects.toBeInstanceOf(SheetPhotoError);
    await expect(broken).rejects.toMatchObject({ index: 4 });

    // 7000×7000 = 49 Мп — больше предела 40 Мп, хотя файл одного цвета весит мало.
    const huge = await sharp({ create: { width: 7000, height: 7000, channels: 3, background: "#777" } }).png().toBuffer();
    await expect(composeCharacterSheet({ faces: [faces[0]!, huge, faces[2]!, faces[3]!], body: whole })).rejects.toMatchObject({ index: 1 });
  });

  it("лиц от одного до четырёх: сетка по числу лиц, лица по порядку крупно, тело справа от сетки; нет лиц или больше четырёх — отказ", async () => {
    const { faces, body: whole } = await samplePhotos();
    const { margin } = SHEET_LAYOUT;
    for (const count of [3, 2, 1]) {
      const sheet = await composeCharacterSheet({ faces: faces.slice(0, count), body: whole });
      writeFileSync(`test-results/shots/ykc-character-sheet-${count}.png`, sheet.data);
      const grid = faceGrid(count);
      expect(grid.cells).toHaveLength(count);
      expect(sheet.height).toBe(SHEET_LAYOUT.height);
      expect(sheet.width).toBeLessThanOrEqual(SHEET_LAYOUT.maxWidth);
      expect(sheet.faceFound).toHaveLength(count + 1);
      const at = await pixels(sheet.data);
      for (const [index, cell] of grid.cells.entries()) {
        // Ячейка не мельче ячейки сетки 2×2 и в пропорциях лица.
        expect(cell.width).toBeGreaterThanOrEqual(SHEET_LAYOUT.face.width);
        expect(cell.width / cell.height).toBeCloseTo(SHEET_LAYOUT.face.width / SHEET_LAYOUT.face.height, 1);
        const left = margin + cell.left;
        const top = margin + cell.top;
        expect(near(at(left + 8, top + cell.height - 8), BACKGROUNDS[index]!.rgb), `фон лица ${index + 1} из ${count}`).toBe(true);
        expect(near(at(left + cell.width / 2, top + cell.height / 2), SKIN, 24), `лицо ${index + 1} из ${count}`).toBe(true);
      }
      // Тело — справа от сетки лиц.
      const bodyLeft = margin + grid.width + SHEET_LAYOUT.gap;
      expect(near(at((bodyLeft + sheet.width - margin) / 2, margin + SHEET_LAYOUT.body.height * 0.8), { r: 31, g: 53, b: 80 })).toBe(true);
      expect(at(bodyLeft - SHEET_LAYOUT.gap / 2, SHEET_LAYOUT.height / 2)).toEqual(WHITE);
    }
    // Одно и то же фото и на лице, и на теле.
    const same = await composeCharacterSheet({ faces: [whole], body: whole });
    expect(same.faceFound).toHaveLength(2);
    await expect(composeCharacterSheet({ faces: [], body: whole })).rejects.toThrow(/лиц/);
    await expect(composeCharacterSheet({ faces: [...faces, faces[0]!], body: whole })).rejects.toThrow(/лиц/);
  });
});

// Настоящее лицо на большом цветном фоне: так выглядит фото, где человек занимает малую часть кадра.
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");

async function onCanvas(width: number, height: number, left: number, top: number, scale = 1, mirror = false) {
  let person = sharp(ASTRONAUT).resize(Math.round(512 * scale));
  if (mirror) person = person.flop();
  return sharp({ create: { width, height, channels: 3, background: "#8aa0b0" } })
    .composite([{ input: await person.png().toBuffer(), left, top }])
    .png()
    .toBuffer();
}

async function realPhotos() {
  return {
    faces: await Promise.all([
      onCanvas(1200, 1600, 344, 500),
      onCanvas(1400, 1800, 188, 300, 2),
      onCanvas(1200, 1600, 344, 700, 1, true),
      // Голова у самого верха фото: кадр не должен уйти выше фото.
      onCanvas(1200, 1600, 344, -40),
    ]),
    body: await onCanvas(1500, 2000, 494, 300),
  };
}

async function cell(sheet: Buffer, index: number) {
  const { margin, gap, face: size } = SHEET_LAYOUT;
  const left = margin + (index % 2) * (size.width + gap);
  const top = margin + Math.floor(index / 2) * (size.height + gap);
  const { data, info } = await sharp(sheet)
    .extract({ left, top, width: size.width, height: size.height })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

describe("карта персонажа: кадры по лицу", () => {
  it("лица крупно и в одном масштабе во всех ячейках, лицо целиком", async () => {
    const sheet = await composeCharacterSheet(await realPhotos());
    writeFileSync("test-results/shots/ykc-character-sheet-faces.png", sheet.data);
    expect(sheet.faceFound).toEqual([true, true, true, true, true]);
    const heights: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const [found] = await detectFaces(await cell(sheet.data, index));
      expect(found, `лицо в ячейке ${index + 1}`).toBeDefined();
      heights.push(found!.height);
      // Лицо — около половины высоты ячейки (было меньше четверти), над лбом и под подбородком есть место.
      expect(found!.height / SHEET_LAYOUT.face.height).toBeGreaterThan(0.42);
      // Над лбом место для волос — кроме фото, где голова у самого верха: выше фото кадру взять нечего.
      if (index !== 3) expect(found!.y).toBeGreaterThan(found!.height * 0.25);
      expect(found!.y + found!.height).toBeLessThan(SHEET_LAYOUT.face.height);
    }
    expect(Math.max(...heights) / Math.min(...heights)).toBeLessThan(1.15);
  });

  it("фото тела — плотно по человеку: панель уже прежней, карта уже, высота та же", async () => {
    const sheet = await composeCharacterSheet(await realPhotos());
    expect(sheet.height).toBe(SHEET_LAYOUT.height);
    expect(sheet.width).toBeLessThan(SHEET_LAYOUT.width);
    expect(sheet.width).toBeGreaterThanOrEqual(SHEET_LAYOUT.minWidth);
    expect((await sharp(sheet.data).metadata()).width).toBe(sheet.width);
  });

  it("одни и те же фото и поправки — байт в байт та же карта", async () => {
    const photos = await realPhotos();
    const framing = { faces: [undefined, { zoom: 1.2, shiftX: 0.05 }], body: { width: 1.2 } };
    const [first, second] = await Promise.all([composeCharacterSheet({ ...photos, framing }), composeCharacterSheet({ ...photos, framing })]);
    expect(first.data.equals(second.data)).toBe(true);
  });

  it("поправка одной ячейки меняет только её: zoom больше — лицо мельче", async () => {
    const photos = await realPhotos();
    const base = await composeCharacterSheet(photos);
    const zoomed = await composeCharacterSheet({ ...photos, framing: { faces: [undefined, { zoom: 1.4 }] } });
    expect((await cell(zoomed.data, 0)).data.equals((await cell(base.data, 0)).data)).toBe(true);
    const [before] = await detectFaces(await cell(base.data, 1));
    const [after] = await detectFaces(await cell(zoomed.data, 1));
    expect(after!.height).toBeLessThan(before!.height * 0.8);
  });

  it("поправка тела: шире — панель шире", async () => {
    // Человек крупнее: кадр шире нижнего предела панели, есть куда расти.
    const photos = { ...(await realPhotos()), body: await onCanvas(1500, 2000, 238, 300, 2) };
    const base = await composeCharacterSheet(photos);
    const wider = await composeCharacterSheet({ ...photos, framing: { body: { width: 1.3 } } });
    expect(wider.width).toBeGreaterThan(base.width);
  });

  it("лицо не нашлось — карта всё равно собирается, faceFound говорит, где", async () => {
    const { faces } = await realPhotos();
    const sheet = await composeCharacterSheet({ faces, body: await body(1000, 1500) });
    expect(sheet.faceFound).toEqual([true, true, true, true, false]);
    expect(sheet.width).toBe(SHEET_LAYOUT.width);
  });
});
