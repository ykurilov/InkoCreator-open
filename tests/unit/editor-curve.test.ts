import { describe, expect, it } from "vitest";
import { addPoint, curveLine, movePoint, removePoint, STRAIGHT } from "@/features/viewer/editor/curve";

// Кривая «Редактора» (specs/018-image-lightroom): точки 0–255, по возрастанию входа, концы не исчезают, линия
// монотонна и проходит через точки.

describe("кривая", () => {
  it("прямая по умолчанию — от 0 до 255", () => {
    expect(STRAIGHT).toEqual([[0, 0], [255, 255]]);
  });

  it("точка встаёт по порядку входа; на занятом месте вторая не появляется", () => {
    const { points, index } = addPoint(STRAIGHT, 100, 140);
    expect(points).toEqual([[0, 0], [100, 140], [255, 255]]);
    expect(index).toBe(1);
    expect(addPoint(points, 100.4, 20).points).toHaveLength(3);
  });

  it("точку нельзя увести за соседей; концы ходят только по выходу", () => {
    const points = addPoint(addPoint(STRAIGHT, 100, 100).points, 180, 180).points;
    expect(movePoint(points, 1, 250, 300)[1]).toEqual([179, 255]);
    expect(movePoint(points, 0, 90, -20)[0]).toEqual([0, 0]);
    expect(movePoint(points, 3, 10, 200)[3]).toEqual([255, 200]);
  });

  it("убрать можно только среднюю точку", () => {
    const points = addPoint(STRAIGHT, 100, 100).points;
    expect(removePoint(points, 1)).toEqual(STRAIGHT);
    expect(removePoint(points, 0)).toBe(points);
  });

  it("линия проходит через точки и не идёт вспять", () => {
    const points: [number, number][] = [[0, 0], [60, 20], [128, 200], [255, 255]];
    const line = curveLine(points, 256);
    expect(line).toHaveLength(256);
    expect(line[60]).toBeCloseTo(20, 0);
    expect(line[128]).toBeCloseTo(200, 0);
    for (let x = 1; x < 256; x++) expect(line[x]!).toBeGreaterThanOrEqual(line[x - 1]! - 1e-9);
    for (const y of line) expect(y).toBeGreaterThanOrEqual(0);
  });
});
