import { describe, expect, it } from "vitest";
import { editRecipeSchema } from "@shared/api/edit-recipe";
import { imageEditRequestSchema } from "@shared/api/image-edit";
import { imageMaskRequestSchema } from "@shared/api/image-masks";
import { GLOBAL_CONTROLS, LOCAL_CONTROLS, MAX_MASKS, formatControl, maskAreaOf } from "@shared/photo-edit/controls";
import { legacyColorRows } from "@shared/photo-edit/legacy-color";
import { LOOK_IDS } from "@shared/photo-edit/look-list";
import { aiMaskIdsOf, isNeutralRecipe, normalizeCurve, normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";

const MASK_ID = "7d3f1c2a-1b2c-4d5e-8f90-123456789abc";
const sky = (local: Record<string, number> = { exposure: -50 }) => ({ id: "sky", local, parts: [{ op: "add", kind: "ai", area: "sky", maskId: MASK_ID }] });

describe("ползунки", () => {
  it("id не повторяются, «без изменений» внутри шкалы", () => {
    for (const controls of [GLOBAL_CONTROLS, LOCAL_CONTROLS]) {
      expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
      for (const c of controls) expect(c.neutral >= c.min && c.neutral <= c.max).toBe(true);
    }
  });

  it("экспозиция показывается в ступенях, остальное — целыми", () => {
    const exposure = GLOBAL_CONTROLS.find((c) => c.id === "exposure")!;
    expect(formatControl(exposure, 35)).toBe("+0,35");
    expect(formatControl(exposure, -150)).toBe("−1,50");
    expect(formatControl(GLOBAL_CONTROLS.find((c) => c.id === "contrast")!, -8)).toBe("−8");
    expect(formatControl(GLOBAL_CONTROLS.find((c) => c.id === "vignetteMidpoint")!, 60)).toBe("60");
  });

  it("область неба отображается в маску неба", () => {
    expect(maskAreaOf("sky")).toBe("sky");
  });
});

describe("normalizeRecipe", () => {
  it("пустое и мусор — пустой рецепт", () => {
    expect(normalizeRecipe(undefined)).toEqual({ v: 2 });
    expect(normalizeRecipe("x")).toEqual({ v: 2 });
    expect(isNeutralRecipe(normalizeRecipe({ global: { contrast: 0, vignetteMidpoint: 50 } }))).toBe(true);
  });

  it("значения целые, в шкалах, «без изменений» не хранится", () => {
    const recipe = normalizeRecipe({ global: { exposure: 1234.6, contrast: -0.2, sharpness: -5, grainSize: 25, whites: 12.4, unknown: 5 } });
    expect(recipe.global).toEqual({ exposure: 400, whites: 12 });
  });

  it("кривая: по порядку, один выход на вход, прямая — нет кривой", () => {
    expect(normalizeCurve([[255, 255], [0, 0]])).toBeUndefined();
    expect(normalizeCurve([[128, 140]])).toBeUndefined();
    expect(normalizeCurve([[200, 300], [0, 10], [200, 190], [64.4, 50]])).toEqual([[0, 10], [64, 50], [200, 190]]);
    const many = Array.from({ length: 30 }, (_, i) => [i * 8, i * 8 + 1]);
    expect(normalizeCurve(many)).toHaveLength(16);
    expect(normalizeRecipe({ curve: { rgb: [[0, 0], [255, 255]], r: [[0, 20], [255, 255]] } }).curve).toEqual({ r: [[0, 20], [255, 255]] });
  });

  it("цвет по оттенкам и тонирование: без изменений — нет; оттенок без насыщенности не считается", () => {
    const recipe = normalizeRecipe({
      mixer: { red: { hue: 0, sat: 0 }, blue: { sat: -30, lum: 200 } },
      grading: { shadows: { hue: 200, sat: 0 }, highlights: { hue: 40, sat: 20 }, blending: 50, balance: -10 },
    });
    expect(recipe.mixer).toEqual({ blue: { sat: -30, lum: 100 } });
    expect(recipe.grading).toEqual({ highlights: { hue: 40, sat: 20 }, balance: -10 });
    expect(normalizeRecipe({ grading: { shadows: { hue: 200 }, balance: 30 } }).grading).toBeUndefined();
  });

  it("стиль: известный id и сила > 0", () => {
    expect(normalizeRecipe({ look: { id: LOOK_IDS[0], amount: 70.4 } }).look).toEqual({ id: LOOK_IDS[0], amount: 70 });
    expect(normalizeRecipe({ look: { id: "nope", amount: 50 } }).look).toBeUndefined();
    expect(normalizeRecipe({ look: { id: LOOK_IDS[0], amount: 0 } }).look).toBeUndefined();
  });

  it("выделения: без настроек, частей или силы — убираются; не больше восьми; id не повторяются", () => {
    const recipe = normalizeRecipe({
      masks: [sky({}), { id: "a", local: { exposure: 10 }, parts: [] }, { ...sky(), amount: 0 }, sky(), sky({ contrast: 20 })],
    });
    expect(recipe.masks?.map((m) => m.id)).toEqual(["sky", "mask-2"]);
    expect(normalizeRecipe({ masks: Array.from({ length: 12 }, (_, i) => ({ ...sky(), id: `m${i}` })) }).masks).toHaveLength(MAX_MASKS);

    const dupMask2 = normalizeRecipe({
      masks: [{ ...sky(), id: "mask-2" }, { ...sky({ contrast: 10 }), id: "mask-2" }],
    });
    expect(dupMask2.masks?.map((m) => m.id)).toEqual(["mask-2", "mask-3"]);

    const dupChain = normalizeRecipe({
      masks: [{ ...sky(), id: "mask-2" }, { ...sky({ contrast: 10 }), id: "mask-3" }, { ...sky({ shadows: 5 }), id: "mask-2" }],
    });
    expect(dupChain.masks?.map((m) => m.id)).toEqual(["mask-2", "mask-3", "mask-4"]);
  });

  it("части выделений: кисть, градиенты — в долях картинки, неверные отброшены", () => {
    const recipe = normalizeRecipe({
      masks: [
        {
          id: "m",
          invert: true,
          amount: 60,
          local: { shadows: 30, sharpness: -20 },
          parts: [
            { op: "add", kind: "brush", strokes: [{ points: [0.123456, 1.5, 0.5], size: 0.9, feather: 120, flow: 50, erase: true }, { points: [0.1], size: 0.1 }] },
            { op: "subtract", kind: "linear", from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.3 } },
            { op: "intersect", kind: "radial", center: { x: 0.5, y: 0.5 }, rx: 0.2, ry: 0.3, angle: 190, feather: 40, inside: false },
            { op: "add", kind: "linear", from: { x: 0.2, y: 0.2 }, to: { x: 0.2, y: 0.2 } },
            { op: "add", kind: "ai", area: "hair", maskId: MASK_ID },
            { op: "weird", kind: "ai", area: "sky", maskId: MASK_ID },
          ],
        },
      ],
    });
    const mask = recipe.masks![0]!;
    expect(mask).toMatchObject({ id: "m", invert: true, amount: 60, local: { shadows: 30, sharpness: -20 } });
    expect(mask.parts).toEqual([
      { op: "add", kind: "brush", strokes: [{ points: [0.1235, 1], size: 0.5, feather: 100, flow: 50, erase: true }] },
      { op: "subtract", kind: "linear", from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.3 } },
      { op: "intersect", kind: "radial", center: { x: 0.5, y: 0.5 }, rx: 0.2, ry: 0.3, angle: -170, feather: 40, inside: false },
      { op: "add", kind: "ai", area: "sky", maskId: MASK_ID },
    ]);
  });

  it("нормальный рецепт не меняется повторной нормализацией и проходит проверку запроса", () => {
    const recipe = normalizeRecipe({
      look: { id: LOOK_IDS[2], amount: 80 },
      global: { exposure: 35, vibrance: 20, vignette: -30, vignetteMidpoint: 40 },
      curve: { rgb: [[0, 10], [128, 140], [255, 245]] },
      mixer: { orange: { lum: 15 } },
      grading: { shadows: { hue: 200, sat: 15, lum: -5 }, blending: 70 },
      masks: [sky(), { id: "g", local: { exposure: -30 }, parts: [{ op: "add", kind: "linear", from: { x: 0.5, y: -0.1 }, to: { x: 0.5, y: 0.4 } }] }],
    });
    expect(normalizeRecipe(recipe)).toEqual(recipe);
    expect(editRecipeSchema.parse(recipe)).toEqual(recipe);
    expect(isNeutralRecipe(recipe)).toBe(false);
  });

  it("проверка запроса отклоняет значения вне шкалы", () => {
    expect(editRecipeSchema.safeParse({ v: 2, global: { contrast: 101 } }).success).toBe(false);
    expect(editRecipeSchema.safeParse({ v: 2, global: { contrast: 1.5 } }).success).toBe(false);
    expect(editRecipeSchema.safeParse({ v: 1 }).success).toBe(false);
    expect(editRecipeSchema.safeParse({ v: 2, masks: [{ ...sky(), parts: [] }] }).success).toBe(false);
    const request = { clientId: crypto.randomUUID(), sourceResultId: crypto.randomUUID(), recipe: { v: 2, global: { dehaze: 30 } } };
    expect(imageEditRequestSchema.parse(request).recipe).toEqual({ v: 2, global: { dehaze: 30 } });
  });
});

describe("рецепт: сведения", () => {
  it("файлы выделений нейросетью — без повторов", () => {
    const recipe = normalizeRecipe({ masks: [sky(), { ...sky(), id: "sky-2", parts: [{ op: "add", kind: "ai", area: "sky", maskId: MASK_ID }] }] });
    expect(aiMaskIdsOf(recipe)).toEqual([MASK_ID]);
  });

  it("старые работы «Цвет и свет»: подписи изменённого по порядку", () => {
    expect(legacyColorRows({ saturation: -8, exposure: 12, tint: 0 })).toEqual([
      { id: "exposure", label: "Яркость", value: "+12" },
      { id: "saturation", label: "Насыщенность", value: "−8" },
    ]);
    expect(legacyColorRows(undefined)).toEqual([]);
  });
});

describe("запрос выделения", () => {
  it("ровно один источник", () => {
    const id = crypto.randomUUID();
    expect(imageMaskRequestSchema.safeParse({ sourceResultId: id, area: "sky" }).success).toBe(true);
    expect(imageMaskRequestSchema.safeParse({ sourceResultId: id, referenceId: id, area: "sky" }).success).toBe(false);
    expect(imageMaskRequestSchema.safeParse({ area: "subject" }).success).toBe(false);
    expect(imageMaskRequestSchema.safeParse({ sourceResultId: id, area: "background" }).success).toBe(false);
  });
});

describe("точки кривой в рецепте", () => {
  const curve = (rgb: unknown) => editRecipeSchema.safeParse({ v: 2, curve: { rgb } });

  it("пары [вход, выход] читаются как раньше, остальное отклоняется", () => {
    expect(curve([[0, 0], [128, 150], [255, 255]]).success).toBe(true);
    expect(curve([[0, 0]]).success).toBe(false);
    expect(curve([[0, 0], [128]]).success).toBe(false);
    expect(curve([[0, 0], [128, 150, 7]]).success).toBe(false);
    expect(curve([[0, 0], [128, 256]]).success).toBe(false);
    expect(curve([[0, 0], [1.5, 3]]).success).toBe(false);
  });
});
