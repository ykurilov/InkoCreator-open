import { describe, expect, it } from "vitest";
import { cardSrcSet } from "@/features/feed/srcset";

// Набор размеров картинки карточки ленты: браузер выбирает по ширине колонки и плотности экрана. Ширины — настоящие:
// миниатюра и превью вписаны в квадрат 480 и 1600 точек, средний — в рамку 960 в ширину и 1280 в высоту, без увеличения.

const urls = { thumbUrl: "/t", middleUrl: "/m", previewUrl: "/p" };

describe("размеры картинки карточки", () => {
  it("есть средний — три размера с настоящими ширинами", () => {
    expect(cardSrcSet({ ...urls, width: 2400, height: 1800 })).toBe("/t 480w, /m 960w, /p 1600w");
  });

  it("вертикальная картинка: средний вписан в рамку 960×1280 — у 3:4 и 9:16 он шире половины превью", () => {
    expect(cardSrcSet({ ...urls, width: 1800, height: 2400 })).toBe("/t 360w, /m 960w, /p 1200w");
    expect(cardSrcSet({ ...urls, width: 1080, height: 1920 })).toBe("/t 270w, /m 720w, /p 900w");
    expect(cardSrcSet({ ...urls, width: 1000, height: 4000 })).toBe("/t 120w, /m 320w, /p 400w");
  });

  it("маленькая картинка не растягивалась: размеры одной ширины не повторяются, берётся самый лёгкий", () => {
    expect(cardSrcSet({ ...urls, width: 800, height: 600 })).toBe("/t 480w, /m 800w");
    expect(cardSrcSet({ ...urls, width: 300, height: 200 })).toBe("/t 300w");
  });

  it("старая работа без среднего — как раньше: миниатюра и превью", () => {
    expect(cardSrcSet({ thumbUrl: "/t", previewUrl: "/p", width: 2400, height: 1800 })).toBe("/t 480w, /p 1600w");
  });

  it("без превью набора нет", () => {
    expect(cardSrcSet({ thumbUrl: "/t", previewUrl: null, width: 2400, height: 1800 })).toBeUndefined();
  });
});
