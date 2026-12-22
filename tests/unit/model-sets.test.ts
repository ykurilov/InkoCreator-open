import { describe, expect, it } from "vitest";
import {
  applyOp,
  filterKnown,
  mergeNovelties,
  noveltyUntil,
  NOVELTY_DAYS,
  orderMine,
  pinOrderOp,
  seedSet,
  type ModelSet,
} from "@shared/model-sets";

// Правила личного набора моделей (specs/013-my-models): одни и те же на сервере и на экране.

const set = (models: string[], extra: Partial<ModelSet> = {}): ModelSet => ({ models, orderMode: "usage", removed: [], ...extra });

describe("applyOp", () => {
  it("add ставит модель в конец и снимает пометку «убрана»", () => {
    expect(applyOp(set(["a", "b"], { removed: ["c"] }), { op: "add", modelId: "c" })).toEqual(set(["a", "b", "c"]));
  });

  it("add уже добавленной ничего не меняет", () => {
    expect(applyOp(set(["a", "b"]), { op: "add", modelId: "a" })).toEqual(set(["a", "b"]));
  });

  it("remove убирает из набора и помечает «убрана» без повторов", () => {
    const once = applyOp(set(["a", "b"]), { op: "remove", modelId: "a" });
    expect(once).toEqual(set(["b"], { removed: ["a"] }));
    expect(applyOp(applyOp(once, { op: "add", modelId: "a" }), { op: "remove", modelId: "a" }).removed).toEqual(["a"]);
  });

  it("remove модели не из набора всё равно помечает её «убрана»: новинка её не вернёт", () => {
    expect(applyOp(set(["a"]), { op: "remove", modelId: "z" })).toEqual(set(["a"], { removed: ["z"] }));
  });

  it("order ставит свой порядок и режим «свой»", () => {
    expect(applyOp(set(["a", "b", "c"]), { op: "order", models: ["c", "a", "b"] })).toEqual(
      set(["c", "a", "b"], { orderMode: "manual" }),
    );
  });

  it("order не добавляет чужих моделей и не теряет пропущенные: они в конце в прежнем порядке", () => {
    expect(applyOp(set(["a", "b", "c", "d"]), { op: "order", models: ["d", "x", "b", "d"] }).models).toEqual(["d", "b", "a", "c"]);
  });

  it("mode меняет только режим", () => {
    expect(applyOp(set(["b", "a"], { orderMode: "manual" }), { op: "mode", mode: "usage" })).toEqual(set(["b", "a"]));
  });
});

describe("orderMine", () => {
  it("по частоте: чаще — выше, равные — в порядке набора", () => {
    expect(orderMine(set(["a", "b", "c", "d"]), { c: 3, a: 1, d: 1 }, [])).toEqual(["c", "a", "d", "b"]);
  });

  it("свой порядок не зависит от частоты", () => {
    expect(orderMine(set(["a", "b", "c"], { orderMode: "manual" }), { c: 9 }, [])).toEqual(["a", "b", "c"]);
  });

  it("действующие новинки — первыми в обоих режимах", () => {
    expect(orderMine(set(["a", "n", "b"]), { a: 5, b: 2 }, ["n"])).toEqual(["n", "a", "b"]);
    expect(orderMine(set(["a", "n", "b"], { orderMode: "manual" }), {}, ["n"])).toEqual(["n", "a", "b"]);
  });

  it("новинка не из набора в «Мои модели» не попадает", () => {
    expect(orderMine(set(["a"]), {}, ["n"])).toEqual(["a"]);
  });
});

describe("seedSet", () => {
  it("новичок: действующие новинки, затем стартовый набор", () => {
    expect(seedSet([], ["s1", "s2"], ["n"])).toEqual(set(["n", "s1", "s2"]));
  });

  it("бывалый: свои модели по частоте, затем стартовый без повторов", () => {
    expect(seedSet(["x", "s2"], ["s1", "s2"], [])).toEqual(set(["x", "s2", "s1"]));
  });
});

describe("mergeNovelties", () => {
  it("добавляет недостающие новинки наверх", () => {
    expect(mergeNovelties(set(["a"]), ["n1", "n2"])).toEqual(set(["n1", "n2", "a"]));
  });

  it("не возвращает убранную и не дублирует имеющуюся", () => {
    const current = set(["a", "n2"], { removed: ["n1"] });
    expect(mergeNovelties(current, ["n1", "n2"])).toBe(current);
  });
});

describe("filterKnown", () => {
  it("модели, которых нет в каталоге, тихо исчезают", () => {
    expect(filterKnown(set(["a", "gone", "b"], { removed: ["gone2", "c"] }), ["a", "b", "c"])).toEqual(
      set(["a", "b"], { removed: ["c"] }),
    );
  });
});

describe("noveltyUntil", () => {
  it(`метка «Новое» горит ${NOVELTY_DAYS} дней с отметки`, () => {
    expect(noveltyUntil(new Date("2026-11-01T10:00:00Z")).toISOString()).toBe("2026-11-15T10:00:00.000Z");
  });
});

describe("pinOrderOp", () => {
  it("«Свой порядок» сохраняет порядок с экрана (по частоте, новинки первыми), а не порядок хранения", () => {
    const stored = set(["a", "b", "c", "d"]);
    const usage = { c: 5, b: 2 };
    const shown = orderMine(stored, usage, ["d"]);
    expect(shown).toEqual(["d", "c", "b", "a"]);
    const pinned = applyOp(stored, pinOrderOp(stored, usage, ["d"]));
    expect(pinned.orderMode).toBe("manual");
    expect(orderMine(pinned, usage, [])).toEqual(shown);
  });
});
