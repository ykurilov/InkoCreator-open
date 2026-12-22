import { describe, expect, it } from "vitest";
import { joinReasons } from "@shared/api/common";
import { invalid } from "@server/http/errors";

// Отказ 422: причина доходит до человека в message, а не общее «Проверьте параметры».

describe("отказ 422", () => {
  it("в message — причины из issues", () => {
    expect(invalid([{ path: "file", message: "Видео длиннее 30 секунд" }]).message).toBe("Видео длиннее 30 секунд");
    expect(invalid([{ path: "a", message: "Первое." }, { path: "b", message: "Второе." }]).message).toBe("Первое. Второе.");
  });

  it("несколько причин без точек читаются отдельными фразами", () => {
    expect(invalid([{ path: "a", message: "Видео длиннее 30 секунд" }, { path: "b", message: "Нужна картинка" }]).message).toBe(
      "Видео длиннее 30 секунд. Нужна картинка",
    );
    expect(joinReasons(["Нет кадра!", "Слишком длинный промпт", "Проверьте размер"])).toBe("Нет кадра! Слишком длинный промпт. Проверьте размер");
  });

  it("причин нет — запасное «Проверьте параметры»", () => {
    expect(invalid([]).message).toBe("Проверьте параметры");
  });
});
