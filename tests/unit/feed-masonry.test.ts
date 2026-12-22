import { describe, expect, it } from "vitest";
import { layoutMasonry, type MasonryOptions } from "@/features/feed/masonry";

// Раскладка ленты: порядок ленты сверху-слева, самое новое — в левом верхнем углу, догрузка снизу не трогает видимое.

type Card = { id: string; width: number; height: number };
const card = (id: string, height = 1024): Card => ({ id, width: 1024, height });
const proportional: MasonryOptions<Card> = {
  columns: 3,
  width: 320, // колонка 100 px при зазоре 10
  gap: 10,
  heightOf: (item, columnWidth) => (columnWidth * item.height) / item.width,
};
const at = (layout: ReturnType<typeof layoutMasonry>, id: string) => {
  const cell = layout.cells.get(id)!;
  return [cell.x, cell.y];
};

describe("раскладка ленты", () => {
  it("первый ряд слева направо, дальше — в самую короткую колонку, с зазорами", () => {
    const layout = layoutMasonry([card("a"), card("b", 2048), card("c"), card("d"), card("e")], proportional);
    expect(at(layout, "a")).toEqual([0, 0]);
    expect(at(layout, "b")).toEqual([110, 0]);
    expect(at(layout, "c")).toEqual([220, 0]);
    expect(at(layout, "d")).toEqual([0, 110]); // a и c одной высоты — берём левую
    expect(at(layout, "e")).toEqual([220, 110]);
    expect(layout.cells.get("b")).toMatchObject({ width: 100, height: 200 });
    expect(layout.height).toBe(210);
  });

  it("новое сверху встаёт в левый верхний угол, остальные сдвигаются по порядку ленты", () => {
    const old = [card("a"), card("b"), card("c"), card("d")];
    const before = layoutMasonry(old, proportional);
    const after = layoutMasonry([card("n"), ...old], proportional);
    expect(at(after, "n")).toEqual([0, 0]);
    expect(at(after, "a")).toEqual(at(before, "b"));
    expect(at(after, "b")).toEqual(at(before, "c"));
    expect(at(after, "c")).toEqual(at(before, "d"));
  });

  it("догрузка снизу не двигает уже показанные карточки", () => {
    const shown = [card("a", 3072), card("b"), card("c", 512), card("d")];
    const before = layoutMasonry(shown, proportional);
    const after = layoutMasonry([...shown, card("x"), card("y", 2048), card("z")], proportional);
    for (const item of shown) expect(after.cells.get(item.id)).toEqual(before.cells.get(item.id));
  });

  it("квадраты ложатся рядами слева направо, высота картинки не важна", () => {
    const items = [card("a", 3072), card("b", 512), card("c"), card("d", 2048)];
    const layout = layoutMasonry(items, { ...proportional, columns: 2, width: 210, heightOf: (_, columnWidth) => columnWidth });
    expect(items.map((item) => at(layout, item.id))).toEqual([
      [0, 0],
      [110, 0],
      [0, 110],
      [110, 110],
    ]);
  });

  it("пустая лента — нулевой высоты", () => {
    expect(layoutMasonry([], proportional)).toEqual({ cells: new Map(), height: 0 });
  });
});
