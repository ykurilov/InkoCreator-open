import { describe, expect, it } from "vitest";
import {
  CARD_SIZES,
  DEFAULT_FEED_VIEW,
  columnsFor,
  groupByDate,
  parseFeedView,
  serializeFeedView,
} from "@/features/feed/view";

// Меню «Вид»: размер карточек меняет число колонок, лента делится по дням, выбор переживает перезагрузку.

describe("число колонок по ширине и размеру карточек", () => {
  it("размер по умолчанию — как было: 2, 3, 4, 5 колонок по ширине", () => {
    const size = DEFAULT_FEED_VIEW.size;
    expect([400, 600, 1000, 1400].map((width) => columnsFor(width, size))).toEqual([2, 3, 4, 5]);
  });

  it("крупнее карточки — меньше колонок, мельче — больше", () => {
    const counts = CARD_SIZES.map((size) => columnsFor(1400, size));
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(counts[0]).toBeGreaterThan(5);
    expect(counts.at(-1)).toBeLessThan(5);
  });

  it("ширина по-прежнему важна: на узком экране колонок меньше при том же размере", () => {
    for (const size of CARD_SIZES) expect(columnsFor(400, size)).toBeLessThan(columnsFor(1400, size));
  });

  it("не меньше одной колонки", () => {
    expect(columnsFor(320, CARD_SIZES.at(-1)!)).toBe(1);
  });
});

describe("группы по датам", () => {
  const now = new Date(2026, 9, 31, 10, 0); // 31 октября 2026, 10:00 по местному времени
  const at = (id: string, y: number, m: number, d: number, h = 12) => ({ id, createdAt: new Date(y, m, d, h).toISOString() });

  it("«Сегодня», «Вчера», дальше дата; порядок ленты сохраняется", () => {
    const items = [
      at("a", 2026, 9, 31, 9),
      at("b", 2026, 9, 31, 0),
      at("c", 2026, 9, 30, 23),
      at("d", 2026, 9, 28),
      at("e", 2026, 9, 28, 1),
    ];
    const groups = groupByDate(items, now);
    expect(groups.map((g) => g.title)).toEqual(["Сегодня", "Вчера", "28 октября"]);
    expect(groups.map((g) => g.items.map((item) => item.id))).toEqual([["a", "b"], ["c"], ["d", "e"]]);
  });

  it("прошлый год — с годом", () => {
    expect(groupByDate([at("x", 2025, 11, 31)], now)[0]!.title).toBe("31 декабря 2025");
  });

  it("ключ группы — сам день: после полуночи «Сегодня» становится «Вчера», а ключ тот же", () => {
    const items = [at("a", 2026, 9, 31)];
    const today = groupByDate(items, now)[0]!;
    const tomorrow = groupByDate(items, new Date(2026, 10, 1, 8))[0]!;
    expect(today.title).toBe("Сегодня");
    expect(tomorrow.title).toBe("Вчера");
    expect(tomorrow.key).toBe(today.key);
  });

  it("пустая лента — без групп", () => {
    expect(groupByDate([], now)).toEqual([]);
  });
});

describe("выбор в браузере", () => {
  it("по умолчанию — плитка, без деления по датам, нынешний размер", () => {
    expect(DEFAULT_FEED_VIEW).toMatchObject({ layout: "masonry", byDate: false });
    expect(columnsFor(1400, DEFAULT_FEED_VIEW.size)).toBe(5);
  });

  it("сохранённое читается обратно", () => {
    const view = { layout: "square" as const, byDate: true, size: CARD_SIZES.at(-1)! };
    expect(parseFeedView(serializeFeedView(view))).toEqual(view);
  });

  it("пусто, мусор или чужие значения — по умолчанию, по каждому полю отдельно", () => {
    expect(parseFeedView(null)).toEqual(DEFAULT_FEED_VIEW);
    expect(parseFeedView("{не json")).toEqual(DEFAULT_FEED_VIEW);
    expect(parseFeedView(JSON.stringify({ layout: "круги", byDate: "да", size: 99 }))).toEqual(DEFAULT_FEED_VIEW);
    expect(parseFeedView(JSON.stringify({ byDate: true }))).toEqual({ ...DEFAULT_FEED_VIEW, byDate: true });
  });
});
