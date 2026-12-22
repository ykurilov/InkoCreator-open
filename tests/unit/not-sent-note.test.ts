import { describe, expect, it } from "vitest";
import { notSentCount, notSentNote } from "@/features/prompt-bar/video-options";

// Панель «вариант 1»: сколько не уйдёт — счётчик в ряду вложений, почему — розовый блок «Помеченное не уйдёт. …».

describe("что не уйдёт: счётчик и розовый блок", () => {
  it("ничего не помечено — ни счётчика, ни блока", () => {
    expect(notSentCount({ references: {} })).toBe(0);
    expect(notSentNote({ references: {} })).toBeNull();
  });

  it("одинаковые причины звучат один раз, разные — по очереди, кадры первыми", () => {
    const dropped = {
      last: "Последний кадр нужен вместе с первым",
      references: { a: "Wan 3.0: не больше 2 референсов", b: "Wan 3.0: не больше 2 референсов" },
    };
    expect(notSentCount(dropped)).toBe(3);
    expect(notSentNote(dropped)).toBe("Помеченное не уйдёт. Последний кадр нужен вместе с первым. Wan 3.0: не больше 2 референсов.");
  });
});
