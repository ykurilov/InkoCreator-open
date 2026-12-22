import { describe, expect, it } from "vitest";
import { BODY_ASPECT, FACE_ASPECT, bodyFrame, faceFrame, type Frame } from "@server/character-sheets/framing";

// Кадры карты персонажа по найденному лицу: лицо — от чуть выше волос до шеи, крупно и в одном масштабе во всех ячейках;
// тело — плотно по человеку, от чуть выше волос до низа фото. Кадр всегда внутри фото, макушка не срезается.

const photo = { width: 1125, height: 2000 };
const face = (x: number, y: number, size: number, noseX = x + size * 0.4) => ({ x, y, width: Math.round(size * 0.8), height: size, noseX, score: 0.9 });

const inside = (frame: Frame, image = photo) => {
  expect(frame.left).toBeGreaterThanOrEqual(0);
  expect(frame.top).toBeGreaterThanOrEqual(0);
  expect(frame.left + frame.width).toBeLessThanOrEqual(image.width);
  expect(frame.top + frame.height).toBeLessThanOrEqual(image.height);
  for (const value of Object.values(frame)) expect(Number.isInteger(value)).toBe(true);
};

describe("кадр лица", () => {
  it("лицо крупно: кадр от выше лба до шеи, пропорции ячейки, лицо по центру", () => {
    const found = face(400, 600, 400);
    const frame = faceFrame(found, photo);
    inside(frame);
    expect(frame.width / frame.height).toBeCloseTo(FACE_ASPECT, 2);
    // Лицо — больше половины высоты кадра.
    expect(found.height / frame.height).toBeGreaterThan(0.5);
    // Над лбом место для волос, под подбородком — шея.
    expect(found.y - frame.top).toBeGreaterThanOrEqual(found.height * 0.45);
    expect(frame.top + frame.height - (found.y + found.height)).toBeGreaterThan(found.height * 0.25);
    expect(Math.abs(frame.left + frame.width / 2 - (found.x + found.width / 2))).toBeLessThan(found.width * 0.1);
  });

  it("один масштаб: лицо занимает одну и ту же долю кадра на любом фото", () => {
    const near = faceFrame(face(300, 600, 500), photo);
    const far = faceFrame(face(500, 900, 250), photo);
    expect(500 / near.height).toBeCloseTo(250 / far.height, 2);
  });

  it("лицо у верхнего края: кадр не выходит за фото и не режет макушку — сдвигается вниз", () => {
    const found = face(400, 80, 400);
    const frame = faceFrame(found, photo);
    inside(frame);
    expect(frame.top).toBe(0);
    expect(frame.top + frame.height).toBeGreaterThan(found.y + found.height);
  });

  it("лицо почти во всё фото: кадр ужимается до фото, верх фото остаётся в кадре", () => {
    const small = { width: 600, height: 700 };
    const found = { x: 100, y: 120, width: 400, height: 500, noseX: 300, score: 0.9 };
    const frame = faceFrame(found, small);
    inside(frame, small);
    expect(frame.top).toBe(0);
    expect(frame.width / frame.height).toBeCloseTo(FACE_ASPECT, 2);
  });

  it("голова в профиль: кадр смещается к затылку, а не по рамке лица", () => {
    // Нос у левого края рамки — человек смотрит влево, затылок справа.
    const found = face(300, 600, 400, 300);
    const frame = faceFrame(found, photo);
    expect(frame.left + frame.width / 2).toBeGreaterThan(found.x + found.width / 2 + found.width * 0.2);
  });

  it("подстройка: zoom меняет размер кадра, shiftX и shiftY двигают кадр на долю его размера", () => {
    const found = face(400, 700, 300);
    const base = faceFrame(found, photo);
    const closer = faceFrame(found, photo, { zoom: 0.8 });
    expect(closer.height).toBeCloseTo(base.height * 0.8, -1);
    const right = faceFrame(found, photo, { shiftX: 0.1 });
    expect(right.left - base.left).toBeCloseTo(base.width * 0.1, -1);
    const lower = faceFrame(found, photo, { shiftY: 0.1 });
    expect(lower.top - base.top).toBeCloseTo(base.height * 0.1, -1);
    // Сдвиг за край фото упирается в край.
    inside(faceFrame(found, photo, { shiftX: -0.5, shiftY: -0.5, zoom: 1.6 }));
  });
});

describe("кадр тела", () => {
  it("плотно по человеку: от выше волос до низа фото, ширина по размеру головы, а не всё фото", () => {
    const found = face(480, 480, 260);
    const frame = bodyFrame(found, photo);
    inside(frame);
    expect(frame.top).toBeLessThanOrEqual(found.y - found.height * 0.45);
    expect(frame.top).toBeGreaterThanOrEqual(found.y - found.height * 0.8);
    expect(frame.top + frame.height).toBe(photo.height);
    expect(frame.width).toBeLessThan(photo.width * 0.85);
    expect(frame.width / frame.height).toBeGreaterThanOrEqual(BODY_ASPECT.min - 0.01);
    expect(frame.width / frame.height).toBeLessThanOrEqual(BODY_ASPECT.max + 0.01);
  });

  it("голова у верхнего края: верх кадра — верх фото", () => {
    const frame = bodyFrame(face(480, 40, 200), photo);
    expect(frame.top).toBe(0);
    inside(frame);
  });

  it("широкий кадр (по пояс крупно): ширина в пределе панели, кадр внутри фото", () => {
    const wide = { width: 2000, height: 1500 };
    const frame = bodyFrame(face(800, 200, 500), wide);
    inside(frame, wide);
    expect(frame.width / frame.height).toBeLessThanOrEqual(BODY_ASPECT.max + 0.01);
  });

  it("подстройка: width шире или уже, shiftX вбок, shiftY двигает верх кадра", () => {
    const found = face(480, 480, 260);
    const base = bodyFrame(found, photo);
    expect(bodyFrame(found, photo, { width: 1.2 }).width).toBeGreaterThan(base.width);
    expect(bodyFrame(found, photo, { width: 0.8 }).width).toBeLessThan(base.width);
    expect(bodyFrame(found, photo, { shiftX: 0.1 }).left).toBeGreaterThan(base.left);
    expect(bodyFrame(found, photo, { shiftY: -0.05 }).top).toBeLessThan(base.top);
  });
});
