import { describe, expect, it } from "vitest";
import { brushPlan, spendZone, zoneOfAction, zoneOps, type BrushStroke } from "@/features/viewer/brush-zones";

// «Править кистью»: кисть закрашивает, что изменить, ластик стирает картинку — это убрать. Последний штрих главнее:
// ластик поверх закрашенного снимает закраску, кисть поверх стёртого возвращает картинку и закрашивает.

const stroke = (mode: BrushStroke["mode"], x = 0.5): BrushStroke => ({ mode, size: 0.1, points: [{ x, y: 0.5 }] });

describe("зоны штрихов", () => {
  it("кисть — зона «Изменить», ластик — зона «Убрать»", () => {
    expect(zoneOfAction("edit")).toBe("paint");
    expect(zoneOfAction("remove")).toBe("erase");
  });

  it("свой штрих добавляет в зону, чужой вырезает из неё — по порядку", () => {
    const paint = stroke("paint", 0.2);
    const erase = stroke("erase", 0.4);
    const paintAgain = stroke("paint", 0.6);
    const strokes = [paint, erase, paintAgain];
    expect(zoneOps(strokes, "paint")).toEqual([
      { stroke: paint, op: "add" },
      { stroke: erase, op: "cut" },
      { stroke: paintAgain, op: "add" },
    ]);
    expect(zoneOps(strokes, "erase")).toEqual([
      { stroke: paint, op: "cut" },
      { stroke: erase, op: "add" },
      { stroke: paintAgain, op: "cut" },
    ]);
  });

  it("отправленная зона гаснет, но по-прежнему вырезает из другой — нарисованное не возвращается и не теряется", () => {
    const paint = stroke("paint", 0.2);
    const erase = stroke("erase", 0.4);
    const spent = spendZone([paint, erase], "erase");
    expect(spent).toHaveLength(2);
    expect(zoneOps(spent, "erase")).toEqual([{ stroke: spent[0], op: "cut" }]);
    expect(zoneOps(spent, "paint")).toEqual([
      { stroke: spent[0], op: "add" },
      { stroke: spent[1], op: "cut" },
    ]);
    // Исходные штрихи не меняются.
    expect(erase.spent).toBeUndefined();
  });
});

describe("кнопки и подсказка", () => {
  it("пусто: обе кнопки выключены, подсказка про кисть и ластик", () => {
    const plan = brushPlan({ painted: false, erased: false, hasPrompt: false });
    expect(plan.editEnabled).toBe(false);
    expect(plan.removeEnabled).toBe(false);
    expect(plan.main).toBe("edit");
    expect(plan.hint).toMatch(/закрасьте кистью.*ластиком/);
  });

  it("только стёртое: главная «Убрать», текст не нужен", () => {
    const plan = brushPlan({ painted: false, erased: true, hasPrompt: false });
    expect(plan.main).toBe("remove");
    expect(plan.removeEnabled).toBe(true);
    expect(plan.editEnabled).toBe(false);
    expect(plan.promptNeeded).toBe(false);
    expect(plan.closesAfter("remove")).toBe(true);
  });

  it("только закрашенное: главная «Изменить», без текста не запускается, «Убрать» выключено", () => {
    const blank = brushPlan({ painted: true, erased: false, hasPrompt: false });
    expect(blank.main).toBe("edit");
    expect(blank.editEnabled).toBe(false);
    expect(blank.removeEnabled).toBe(false);
    expect(blank.promptNeeded).toBe(true);
    expect(blank.hint).toMatch(/Напишите, что сделать/);
    const written = brushPlan({ painted: true, erased: false, hasPrompt: true });
    expect(written.editEnabled).toBe(true);
    expect(written.hint).toBeNull();
    expect(written.closesAfter("edit")).toBe(true);
  });

  it("и то и другое: каждая кнопка — по своей зоне, после первой окно остаётся со второй", () => {
    const plan = brushPlan({ painted: true, erased: true, hasPrompt: false });
    expect(plan.removeEnabled).toBe(true);
    expect(plan.editEnabled).toBe(false);
    expect(plan.main).toBe("remove");
    expect(plan.hint).toMatch(/«Убрать».*стёрт.*«Изменить».*закраш/);
    expect(plan.closesAfter("remove")).toBe(false);
    const written = brushPlan({ painted: true, erased: true, hasPrompt: true });
    expect(written.editEnabled).toBe(true);
    expect(written.main).toBe("edit");
    expect(written.closesAfter("edit")).toBe(false);
  });
});
