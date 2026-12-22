import { describe, expect, it } from "vitest";
import { dropIndex, moveById, moveItem } from "@/features/model-sets/sortable";

describe("перетаскивание строк", () => {
  it("moveItem переносит элемент на новое место, не трогая исходный список", () => {
    const list = ["a", "b", "c", "d"];
    expect(moveItem(list, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveItem(list, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveItem(list, 1, 1)).toBe(list);
    expect(list).toEqual(["a", "b", "c", "d"]);
  });

  it("moveItem за границы списка — к краю", () => {
    expect(moveItem(["a", "b", "c"], 0, 9)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, -3)).toEqual(["c", "a", "b"]);
  });

  it("dropIndex: место по середине строк, мимо которых прошёл палец", () => {
    // Строки высотой 40: середины 20, 60, 100, 140. Тянем вторую (индекс 1).
    const centers = [20, 60, 100, 140];
    expect(dropIndex(centers, 1, 70)).toBe(1);
    expect(dropIndex(centers, 1, 101)).toBe(2);
    expect(dropIndex(centers, 1, 500)).toBe(3);
    expect(dropIndex(centers, 1, 19)).toBe(0);
    expect(dropIndex(centers, 1, -50)).toBe(0);
  });

  it("moveById: перечитывание во время жеста переставило список — переезжает та строка, которую тянули", () => {
    // Тянули «a» с первого места на третье, а перечитывание принесло список той же длины в другом порядке.
    expect(moveById(["c", "a", "b"], "a", 2)).toEqual(["c", "b", "a"]);
    expect(moveById(["c", "a", "b"], "a", 1)).toEqual(["c", "a", "b"]);
    // Строку, которую тянули, убрали — порядок не меняется.
    const list = ["c", "b"];
    expect(moveById(list, "a", 0)).toBe(list);
  });
});
