import { describe, expect, it } from "vitest";
import { recipeRows, editLabelOf } from "@/features/viewer/editor/details";

// Подробности работы-правки (specs/018-image-lightroom): подпись «Обработка» / «Кадрирование» и строки
// изменённого — без технических слов.

describe("подробности правки", () => {
  it("подпись: любая обработка, в том числе старая правка цвета, — «Обработка», только кадр — «Кадрирование»", () => {
    expect(editLabelOf("color")).toBe("Обработка");
    expect(editLabelOf("crop")).toBe("Кадрирование");
  });

  it("строки: стиль с силой, изменённые ползунки по порядку, подразделы одной строкой", () => {
    const rows = recipeRows({
      v: 2,
      look: { id: "warm-film", amount: 80 },
      global: { temperature: 14, exposure: -35, vignetteMidpoint: 70 },
      curve: { rgb: [[0, 20], [255, 255]] },
      mixer: { blue: { sat: -20 } },
      grading: { shadows: { hue: 200, sat: 20 } },
    });
    expect(rows.map((row) => [row.label, row.value])).toEqual([
      ["Стиль", "Тёплая плёнка, 80 %"],
      ["Экспозиция", "−0,35"],
      ["Тепло", "+14"],
      ["Середина виньетки", "70"],
      ["Кривая", "изменена"],
      ["По оттенкам", "изменено"],
      ["Тонирование", "есть"],
    ]);
  });

  it("пометки — одной строкой с числом каждого вида (specs/020-image-annotations)", () => {
    const at = { x: 0.1, y: 0.1 };
    const to = { x: 0.5, y: 0.5 };
    const rows = recipeRows({
      v: 2,
      annotations: [
        { id: "a", kind: "arrow", from: at, to, color: "red", width: 0.01 },
        { id: "b", kind: "arrow", from: at, to, color: "red", width: 0.01 },
        { id: "c", kind: "text", at, text: "Сюда", color: "red", size: 0.05 },
        ...["d", "e", "f", "g", "h"].map((id) => ({ id, kind: "rect" as const, from: at, to, color: "blue" as const, width: 0.01 })),
      ],
    });
    expect(rows.map((row) => [row.label, row.value])).toEqual([["Пометки", "2 стрелки, 5 рамок, 1 подпись"]]);
  });
});
