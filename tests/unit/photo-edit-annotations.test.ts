import { describe, expect, it } from "vitest";
import { editRecipeSchema } from "@shared/api/edit-recipe";
import { ANNOTATION_FONT } from "@shared/photo-edit/annotation-font";
import { keepDrawable, layoutText } from "@shared/photo-edit/annotation-text";
import {
  ANNOTATION_COLORS,
  annotationBounds,
  annotationPaths,
  annotationsSvg,
  MAX_ANNOTATIONS,
  textGlyphs,
  normalizeAnnotations,
  type Annotation,
} from "@shared/photo-edit/annotations";
import { isNeutralRecipe, normalizeRecipe, pixelRecipeOf } from "@shared/photo-edit/recipe";
import { annotationOverlay, drawableAnnotations } from "@server/image-edit/annotate";

// Пометки (specs/020-image-annotations): нормальный вид в рецепте, контуры для экрана и сервера, раскладка текста.

const IMAGE = { width: 2000, height: 1000 };
const arrow: Annotation = { id: "a1", kind: "arrow", from: { x: 0.1, y: 0.2 }, to: { x: 0.5, y: 0.6 }, color: "red", width: 0.005 };
const rect: Annotation = { id: "r1", kind: "rect", from: { x: 0.6, y: 0.7 }, to: { x: 0.2, y: 0.1 }, color: "yellow", width: 0.004 };
const text: Annotation = { id: "t1", kind: "text", at: { x: 0.25, y: 0.5 }, text: "Привет, мир!", color: "white", size: 0.03 };

describe("нормальный вид пометок", () => {
  it("числа — в пределах и долях с 4 знаками, рамка — от левого верхнего угла", () => {
    const [a, r] = normalizeAnnotations([
      { ...arrow, from: { x: -0.5, y: 0.123456 }, width: 9 },
      rect,
    ])!;
    expect(a).toEqual({ ...arrow, from: { x: 0, y: 0.1235 }, width: 0.05 });
    expect(r).toMatchObject({ from: { x: 0.2, y: 0.1 }, to: { x: 0.6, y: 0.7 } });
  });

  it("пустая подпись, вырожденная стрелка и рамка, чужой цвет — отбрасываются; пусто — undefined", () => {
    expect(
      normalizeAnnotations([
        { ...text, text: "  \n " },
        { ...arrow, to: arrow.from },
        { ...rect, to: { x: 0.6, y: 0.1 } },
        { ...arrow, color: "#ff0000" },
        { kind: "circle" },
      ]),
    ).toBeUndefined();
    expect(normalizeAnnotations("нет")).toBeUndefined();
  });

  it("текст: до 200 знаков и 5 строк, перевод строки \\r\\n — \\n, без управляющих символов", () => {
    const [long] = normalizeAnnotations([{ ...text, text: "я".repeat(300) }])!;
    expect((long as Extract<Annotation, { kind: "text" }>).text).toHaveLength(200);
    const [lines] = normalizeAnnotations([{ ...text, text: "1\r\n2\n3\n4\n5\n6\u0007" }])!;
    expect((lines as Extract<Annotation, { kind: "text" }>).text).toBe("1\n2\n3\n4\n5");
  });

  it("не больше 30, id без повторов", () => {
    const many = normalizeAnnotations(Array.from({ length: 40 }, () => arrow))!;
    expect(many).toHaveLength(MAX_ANNOTATIONS);
    expect(new Set(many.map((a) => a.id)).size).toBe(MAX_ANNOTATIONS);
  });

  it("замена повторного id не совпадает с уже занятым: пара note-2 и безымянная после note-3", () => {
    const twins = normalizeAnnotations([{ ...arrow, id: "note-2" }, { ...rect, id: "note-2" }])!;
    expect(new Set(twins.map((a) => a.id)).size).toBe(2);
    const gap = normalizeAnnotations([{ ...arrow, id: "note-3" }, { ...rect, id: "a" }, { ...text, id: "" }])!;
    expect(new Set(gap.map((a) => a.id)).size).toBe(3);
  });

  it("текст как на экране: табуляция — пробел, буква со знаком из двух кодов — одна буква", () => {
    const [tab, joined] = normalizeAnnotations([
      { ...text, text: "Цена\t990" },
      { ...text, id: "t2", text: "Мои\u0306 е\u0308ж" },
    ])! as Extract<Annotation, { kind: "text" }>[];
    expect(tab!.text).toBe("Цена 990");
    expect(joined!.text).toBe("Мой ёж");
  });
});

describe("пометки в рецепте", () => {
  it("рецепт только с пометками — не «без изменений», но пиксельная часть пустая", () => {
    const recipe = normalizeRecipe({ v: 2, annotations: [arrow] });
    expect(recipe.annotations).toEqual([arrow]);
    expect(isNeutralRecipe(recipe)).toBe(false);
    expect(isNeutralRecipe(pixelRecipeOf(recipe))).toBe(true);
    expect(pixelRecipeOf(normalizeRecipe({ v: 2, global: { exposure: 20 }, annotations: [arrow] }))).toEqual({ v: 2, global: { exposure: 20 } });
  });

  it("старый рецепт без пометок — как был", () => {
    expect(normalizeRecipe({ v: 2, global: { contrast: 10 } })).toEqual({ v: 2, global: { contrast: 10 } });
  });

  it("схема запроса принимает пометки и отклоняет неверные", () => {
    expect(editRecipeSchema.safeParse({ v: 2, annotations: [arrow, rect, text] }).success).toBe(true);
    expect(editRecipeSchema.safeParse({ v: 2, annotations: [{ ...arrow, color: "pink" }] }).success).toBe(false);
    expect(editRecipeSchema.safeParse({ v: 2, annotations: [{ ...text, text: "я".repeat(201) }] }).success).toBe(false);
    expect(editRecipeSchema.safeParse({ v: 2, annotations: Array.from({ length: 31 }, () => arrow) }).success).toBe(false);
  });

  it("схема: подпись больше 5 строк — отказ, а не молча обрезанная; \\r\\n — один перевод строки", () => {
    expect(editRecipeSchema.safeParse({ v: 2, annotations: [{ ...text, text: "1\r\n2\r\n3\r\n4\r\n5" }] }).success).toBe(true);
    expect(editRecipeSchema.safeParse({ v: 2, annotations: [{ ...text, text: "1\n2\n3\n4\n5\n6" }] }).success).toBe(false);
  });
});

describe("контуры", () => {
  it("стрелка: линия до наконечника и залитый треугольник с вершиной в конце", () => {
    const [line, head] = annotationPaths(arrow, IMAGE, null);
    const red = ANNOTATION_COLORS.find((c) => c.id === "red")!.hex;
    expect(line).toMatchObject({ stroke: red, strokeWidth: 10 });
    expect(line!.d.startsWith("M200 200L")).toBe(true);
    expect(head).toMatchObject({ fill: red });
    expect(head!.d.startsWith("M1000 600L")).toBe(true);
  });

  it("рамка — обводка по углам; ширина — доля длинной стороны", () => {
    const [frame] = annotationPaths(normalizeAnnotations([rect])![0]!, IMAGE, null);
    expect(frame).toMatchObject({ d: "M400 100H1200V700H400Z", strokeWidth: 8, join: "miter" });
  });

  it("подпись: обводка под буквами и сами буквы одним контуром; без шрифта — ничего", () => {
    expect(annotationPaths(text, IMAGE, null)).toEqual([]);
    const [halo, fill] = annotationPaths(text, IMAGE, ANNOTATION_FONT);
    expect(halo!.stroke).toBeDefined();
    expect(fill!.fill).toBe("#FFFFFF");
    expect(halo!.d).toBe(fill!.d);
    // У чёрного текста обводка светлая.
    expect(annotationPaths({ ...text, color: "black" }, IMAGE, ANNOTATION_FONT)[0]!.stroke).toBe("#FFFFFF");
  });

  it("границы пометки — с толщиной линии", () => {
    const b = annotationBounds(normalizeAnnotations([rect])![0]!, IMAGE, null)!;
    expect(b).toEqual({ left: 396, top: 96, right: 1204, bottom: 704 });
  });

  it("SVG кадра: свой viewBox, пути в порядке пометок", () => {
    const svg = annotationsSvg(annotationPaths(arrow, IMAGE, null), { left: 100, top: 50, width: 800, height: 600 });
    expect(svg).toContain('viewBox="100 50 800 600"');
    expect(svg).toContain('width="800" height="600"');
    expect(svg.indexOf("<path")).toBeGreaterThan(0);
  });
});

describe("раскладка текста", () => {
  it("кириллица и латиница есть в шрифте; ширина растёт с текстом, строки — вниз", () => {
    for (const char of "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдеёжзийклмнопрстуфхцчшщъыьэюяABCxyz0123456789.,!?«»—№") expect(ANNOTATION_FONT.glyphs[char], char).toBeDefined();
    const one = layoutText("Кот", 40, ANNOTATION_FONT);
    const two = layoutText("Кот на окне", 40, ANNOTATION_FONT);
    expect(two.width).toBeGreaterThan(one.width);
    const lines = layoutText("Кот\nна окне", 40, ANNOTATION_FONT);
    expect(lines.height).toBeGreaterThan(one.height * 1.8);
    expect(lines.d.length).toBeGreaterThan(0);
  });

  it("неизвестный знак не ломает раскладку", () => {
    expect(layoutText("😀 ok", 20, ANNOTATION_FONT).width).toBeGreaterThan(0);
  });

  it("знака нет в шрифте — раскладка его пропускает, а не рисует «?» (рецепт мимо поля ввода: агент, старая запись)", () => {
    expect(layoutText("Готово 😀!", 30, ANNOTATION_FONT)).toEqual(layoutText("Готово !", 30, ANNOTATION_FONT));
  });

  it("«₽» есть в шрифте: цена в подписи остаётся целиком", () => {
    const glyph = ANNOTATION_FONT.glyphs["₽"];
    expect(glyph).toBeDefined();
    expect(glyph![1]).not.toBe(ANNOTATION_FONT.glyphs["Р"]![1]);
    expect(keepDrawable("990 ₽", ANNOTATION_FONT)).toEqual({ text: "990 ₽", dropped: [] });
  });

  it("стрелки во все стороны, галочки и крестики есть в шрифте — нарисованы, а не «?»", () => {
    for (const char of "→←↑↓↗↘↙↖✓✔✗✘") {
      const glyph = ANNOTATION_FONT.glyphs[char];
      expect(glyph, char).toBeDefined();
      expect(glyph![0], char).toBeGreaterThan(0);
      expect(glyph![1].length, char).toBeGreaterThan(10);
    }
    expect(ANNOTATION_FONT.glyphs["→"]![1]).not.toBe(ANNOTATION_FONT.glyphs["↑"]![1]);
    expect(layoutText("→", 40, ANNOTATION_FONT).d).not.toBe(layoutText("?", 40, ANNOTATION_FONT).d);
  });

  it("знаки, которых шрифт не рисует (эмодзи), убираются при вводе целиком и называются — экран и файл совпадают", () => {
    const { text, dropped } = keepDrawable("Готово ✅ → 😀👍🏽 ок\nвторая\tстрока 😀", ANNOTATION_FONT);
    expect(text).toBe("Готово  →  ок\nвторая\tстрока ");
    expect(dropped).toEqual(["✅", "😀", "👍🏽"]);
    expect(keepDrawable("Привет, кот! №5 «ок» — да…", ANNOTATION_FONT)).toEqual({ text: "Привет, кот! №5 «ок» — да…", dropped: [] });
    expect(keepDrawable("Мои\u0306 е\u0308ж", ANNOTATION_FONT)).toEqual({ text: "Мой ёж", dropped: [] });
  });

  it("одинаковый вход — одинаковый контур (экран и сервер считают одно и то же)", () => {
    expect(layoutText("Подпись", 33, ANNOTATION_FONT).d).toBe(layoutText("Подпись", 33, ANNOTATION_FONT).d);
  });
});

describe("знаки ударения", () => {
  const boxes = (value: string) => layoutText(value, 100, ANNOTATION_FONT).glyphs;

  it("ударение (буква + U+0301) остаётся вместе с буквой; знак, которого шрифт не рисует, уходит, буква остаётся", () => {
    expect(keepDrawable("за\u0301мок", ANNOTATION_FONT)).toEqual({ text: "за\u0301мок", dropped: [] });
    // Убран только знак — и называем только его, на пунктирном кружке, а не букву с ним.
    expect(keepDrawable("кра\u0302н", ANNOTATION_FONT)).toEqual({ text: "кран", dropped: ["\u25CC\u0302"] });
    // Эмодзи с вариантом и рамкой — по-прежнему целиком.
    expect(keepDrawable("1\uFE0F\u20E3 ок", ANNOTATION_FONT)).toEqual({ text: " ок", dropped: ["1\uFE0F\u20E3"] });
  });

  it("знак стоит над своей буквой, а не над следующей, и не сдвигает текст; над заглавной — выше буквы", () => {
    const [a, mark] = boxes("а\u0301");
    const center = (box: { left: number; right: number }) => (box.left + box.right) / 2;
    expect(Math.abs(center(mark!) - center(a!))).toBeLessThan(5);
    expect(mark!.bottom).toBeLessThanOrEqual(a!.top);
    expect(layoutText("за\u0301мок", 100, ANNOTATION_FONT).width).toBeCloseTo(layoutText("замок", 100, ANNOTATION_FONT).width, 5);
    const [capital, high] = boxes("А\u0301");
    expect(high!.bottom).toBeLessThanOrEqual(capital!.top);
  });
});

describe("подпись шире своего шага", () => {
  // «⁄»: шаг 180 единиц, контур — от −219 до 399.
  const slash: Annotation = { id: "s", kind: "text", at: { x: 0.5, y: 0.5 }, text: "⁄", color: "red", size: 0.3 };
  const image = { width: 1000, height: 1000 };

  it("границы подписи — по контурам букв, а не по шагу", () => {
    const bounds = annotationBounds(slash, image, ANNOTATION_FONT)!;
    for (const glyph of textGlyphs(slash, image, ANNOTATION_FONT)) {
      expect(bounds.left).toBeLessThanOrEqual(glyph.bounds.left);
      expect(bounds.right).toBeGreaterThanOrEqual(glyph.bounds.right);
      expect(bounds.top).toBeLessThanOrEqual(glyph.bounds.top);
    }
  });

  it("сервер не обрезает концы знака", () => {
    const overlay = annotationOverlay([slash], image, { left: 0, top: 0, ...image });
    const glyph = textGlyphs(slash, image, ANNOTATION_FONT)[0]!.bounds;
    const right = Math.max(...overlay.map((layer) => layer.left! + Number(String(layer.input).match(/width="(\d+)"/)![1])));
    const left = Math.min(...overlay.map((layer) => layer.left!));
    expect(right).toBeGreaterThanOrEqual(Math.floor(glyph.right));
    expect(left).toBeLessThanOrEqual(Math.ceil(glyph.left));
  });
});

describe("пометки через API", () => {
  it("на файле линия не тоньше 1 px, подпись не мельче 6 px — невидимую не сохранить", () => {
    const image = { width: 1024, height: 768 };
    const thin: Annotation = { ...arrow, width: 0.0001 };
    const tiny: Annotation = { ...text, size: 0.0005 };
    const [line, label] = drawableAnnotations([thin, tiny], image)!;
    expect((line as typeof thin).width * 1024).toBeGreaterThanOrEqual(1);
    expect((label as typeof tiny).size * 1024).toBeGreaterThanOrEqual(6);
    // Обычные — как были.
    expect(drawableAnnotations([arrow, text], image)).toEqual(normalizeAnnotations([arrow, text]));
  });
});
