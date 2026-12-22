import { describe, expect, it } from "vitest";
import { canRedo, canUndo, record, redo, startHistory, undo } from "@/features/viewer/svg-layers/history";

// Отмена в редакторе слоёв: каждое действие — шаг; набор в одном поле подряд — один шаг.

describe("история правок", () => {
  it("отмена и возврат по шагам", () => {
    let h = startHistory(0);
    h = record(h, 1);
    h = record(h, 2);
    expect(h.present).toBe(2);
    h = undo(h);
    expect(h.present).toBe(1);
    expect(canRedo(h)).toBe(true);
    h = redo(h);
    expect(h.present).toBe(2);
    h = undo(undo(h));
    expect(h.present).toBe(0);
    expect(canUndo(h)).toBe(false);
    expect(undo(h)).toBe(h);
  });

  it("новое действие после отмены стирает возврат", () => {
    let h = record(record(startHistory("a"), "b"), "c");
    h = record(undo(h), "d");
    expect(canRedo(h)).toBe(false);
    expect(undo(h).present).toBe("b");
  });

  it("набор в одном поле подряд — один шаг, другое поле — новый", () => {
    let h = startHistory("");
    h = record(h, "П", "text:1");
    h = record(h, "Пр", "text:1");
    h = record(h, "При", "text:1");
    h = record(h, "При!", "text:2");
    expect(undo(h).present).toBe("При");
    expect(undo(undo(h)).present).toBe("");
  });

  it("после отмены набор в том же поле — снова новый шаг", () => {
    let h = record(record(startHistory(""), "a", "t"), "ab", "t");
    h = record(undo(h), "x", "t");
    h = record(h, "xy", "t");
    expect(undo(h).present).toBe("");
  });

  it("то же самое значение — не шаг", () => {
    const h = record(startHistory(5), 5);
    expect(canUndo(h)).toBe(false);
  });

  it("история не растёт без конца", () => {
    let h = startHistory(0);
    for (let i = 1; i <= 500; i += 1) h = record(h, i);
    expect(h.past.length).toBeLessThanOrEqual(200);
  });
});
