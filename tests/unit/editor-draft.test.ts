import { describe, expect, it } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import { lookRecipe } from "@shared/photo-edit/looks";
import {
  applyAuto,
  changedSections,
  editOf,
  hasUnsavedEdit,
  resetSection,
  resumeOf,
  setCurve,
  setGlobal,
  setGradingControl,
  setLook,
  setLookAmount,
  setMixer,
  setWheel,
  startDraft,
} from "@/features/viewer/editor/draft";

// Черновик «Редактора» 018 (specs/018-image-lightroom): рамка и рецепт правки. Что уйдёт на сервер, какие разделы
// изменены, как стиль заполняет ползунки и не стирает ручные правки, как правка продолжается с исходной.

const ITEM = { id: "00000000-0000-4000-8000-000000000001", width: 1600, height: 1200 };

describe("черновик", () => {
  it("новый черновик — вся картинка, рецепт пустой: сохранять нечего, точек нет", () => {
    const draft = startDraft(ITEM);
    expect(draft.frame).toEqual({ left: 0, top: 0, width: 1600, height: 1200 });
    expect(editOf(ITEM, draft)).toEqual({});
    expect(Object.values(changedSections(ITEM, draft)).some(Boolean)).toBe(false);
  });

  it("ползунок: значение в шкале и целое; уходит только изменённое, в разделе — точка", () => {
    let draft = startDraft(ITEM);
    draft = { ...draft, recipe: setGlobal(draft.recipe, "contrast", 250) };
    draft = { ...draft, recipe: setGlobal(draft.recipe, "exposure", 12.6) };
    expect(draft.recipe.global).toMatchObject({ contrast: 100, exposure: 13 });
    expect(editOf(ITEM, draft)).toEqual({ recipe: { v: 2, global: { exposure: 13, contrast: 100 } } });
    expect(changedSections(ITEM, draft)).toMatchObject({ light: true, color: false, looks: false, crop: false });
  });

  it("ползунок с нейтралью не в нуле: вернуть на нейтраль — изменений нет", () => {
    const draft = startDraft(ITEM);
    const moved = setGlobal(draft.recipe, "vignetteMidpoint", 70);
    expect(changedSections(ITEM, { ...draft, recipe: moved }).effects).toBe(true);
    expect(editOf(ITEM, { ...draft, recipe: setGlobal(moved, "vignetteMidpoint", 50) })).toEqual({});
  });

  it("кадр и рецепт вместе; кадр в целых пикселях; рамка мельче предела — не сохранить", () => {
    const draft = { frame: { left: 100.4, top: 50.6, width: 800.2, height: 600 }, recipe: setGlobal(startDraft(ITEM).recipe, "sharpness", 40) };
    expect(editOf(ITEM, draft)).toEqual({ frame: { left: 100, top: 51, width: 800, height: 600 }, recipe: { v: 2, global: { sharpness: 40 } } });
    expect(changedSections(ITEM, draft)).toMatchObject({ crop: true, detail: true });
    expect(editOf(ITEM, { ...draft, frame: { left: 0, top: 0, width: 4, height: 4 } })).toBeNull();
  });

  it("кривая, оттенки и тонирование — точки у «Света» и «Цвета»", () => {
    let recipe = setCurve(startDraft(ITEM).recipe, "rgb", [[0, 0], [64, 40], [255, 255]]);
    expect(changedSections(ITEM, { ...startDraft(ITEM), recipe })).toMatchObject({ light: true, color: false });
    recipe = setMixer(recipe, "blue", "sat", -30);
    recipe = setWheel(recipe, "shadows", { hue: 200, sat: 25 });
    recipe = setGradingControl(recipe, "balance", 10);
    const edit = editOf(ITEM, { ...startDraft(ITEM), recipe })!;
    expect(edit.recipe).toEqual({
      v: 2,
      curve: { rgb: [[0, 0], [64, 40], [255, 255]] },
      mixer: { blue: { sat: -30 } },
      grading: { shadows: { hue: 200, sat: 25 }, balance: 10 },
    });
    expect(changedSections(ITEM, { ...startDraft(ITEM), recipe }).color).toBe(true);
  });

  it("прямая кривая в черновике остаётся (точку можно тянуть), но на сервер не уходит", () => {
    const recipe = setCurve(startDraft(ITEM).recipe, "rgb", [[0, 0], [128, 128], [255, 255]]);
    expect(recipe.curve?.rgb).toHaveLength(3);
    expect(editOf(ITEM, { ...startDraft(ITEM), recipe })).toEqual({});
  });

  it("«Сбросить» раздела возвращает только его ползунки и подразделы", () => {
    let recipe = setGlobal(startDraft(ITEM).recipe, "exposure", 50);
    recipe = setCurve(recipe, "r", [[0, 10], [255, 255]]);
    recipe = setGlobal(recipe, "saturation", 20);
    recipe = setMixer(recipe, "red", "hue", 5);
    const light = resetSection(recipe, "light");
    expect(light.global).toEqual({ saturation: 20 });
    expect(light.curve).toBeUndefined();
    expect(light.mixer).toEqual({ red: { hue: 5 } });
    const color = resetSection(recipe, "color");
    expect(color.global).toEqual({ exposure: 50 });
    expect(color.mixer).toBeUndefined();
  });
});

describe("стили", () => {
  it("стиль заполняет ползунки и запоминается в рецепте", () => {
    const recipe = setLook(startDraft(ITEM).recipe, "warm-film", 100);
    const look = lookRecipe("warm-film", 100);
    expect(recipe.look).toEqual({ id: "warm-film", amount: 100 });
    expect(recipe.global).toEqual(look.global);
    expect(changedSections(ITEM, { ...startDraft(ITEM), recipe }).looks).toBe(true);
  });

  it("ручная правка поверх стиля переживает смену силы и смену стиля", () => {
    let recipe = setLook(startDraft(ITEM).recipe, "warm-film", 100);
    const withLook = recipe.global?.exposure ?? 0;
    recipe = setGlobal(recipe, "exposure", withLook + 30);
    recipe = setLookAmount(recipe, 50);
    expect(recipe.look).toEqual({ id: "warm-film", amount: 50 });
    expect(recipe.global?.exposure ?? 0).toBe((lookRecipe("warm-film", 50).global?.exposure ?? 0) + 30);
    recipe = setLook(recipe, "bw-soft", 100);
    expect(recipe.look?.id).toBe("bw-soft");
    expect(recipe.global?.exposure ?? 0).toBe((lookRecipe("bw-soft", 100).global?.exposure ?? 0) + 30);
  });

  it("«Без стиля» убирает вклад стиля, ручное остаётся", () => {
    let recipe = setLook(startDraft(ITEM).recipe, "vivid", 100);
    recipe = setGlobal(recipe, "whites", (recipe.global?.whites ?? 0) + 12);
    recipe = setLook(recipe, null, 0);
    expect(recipe.look).toBeUndefined();
    expect(recipe.global).toEqual({ whites: 12 });
    expect(editOf(ITEM, { ...startDraft(ITEM), recipe: setLook(setLook(startDraft(ITEM).recipe, "matte", 80), null, 0) })).toEqual({});
  });
});

describe("«Продолжить правку»", () => {
  const SOURCE = { ...ITEM, kind: "image" as const, id: "00000000-0000-4000-8000-000000000002" } as unknown as FeedItem;
  const recipe = { v: 2 as const, look: { id: "moody" as const, amount: 70 }, global: { exposure: -20 } };

  it("правка с рецептом открывается на исходной с её кадром и рецептом", () => {
    const resume = resumeOf({ params: { kind: "image", resolution: "1k", aspect: "4:3", recipe, crop: { left: 10, top: 20, width: 800, height: 600 } }, color: { sourceResultId: SOURCE.id, source: SOURCE } });
    expect(resume?.item).toBe(SOURCE);
    const draft = startDraft(SOURCE, resume);
    expect(draft.frame).toEqual({ left: 10, top: 20, width: 800, height: 600 });
    expect(draft.recipe).toEqual(recipe);
  });

  it("только кадр — открывается на исходной с кадром", () => {
    const resume = resumeOf({ params: { kind: "image", resolution: "1k", aspect: "4:3", crop: { left: 0, top: 0, width: 400, height: 400 } }, crop: { sourceResultId: SOURCE.id, source: SOURCE } });
    expect(resume?.item).toBe(SOURCE);
    expect(startDraft(SOURCE, resume).recipe).toEqual({ v: 2 });
  });

  it("исходную удалили или правка старая (без рецепта) — открывается как обычная картинка", () => {
    expect(resumeOf({ params: { kind: "image", resolution: "1k", aspect: "4:3", recipe }, color: { sourceResultId: null, source: null } })).toBeNull();
    expect(resumeOf({ params: { kind: "image", resolution: "1k", aspect: "4:3", color: { exposure: 10 } }, color: { sourceResultId: SOURCE.id, source: SOURCE } })).toBeNull();
    expect(resumeOf(undefined)).toBeNull();
  });
});

describe("«Авто»", () => {
  it("ставит подобранное, не вернувшее значение — в ноль, остальные ползунки не трогает", () => {
    let recipe = setGlobal(startDraft(ITEM).recipe, "shadows", 40);
    recipe = setGlobal(recipe, "clarity", 25);
    recipe = applyAuto(recipe, { temperature: -12, exposure: 30 });
    expect(editOf(ITEM, { ...startDraft(ITEM), recipe })?.recipe?.global).toEqual({ temperature: -12, exposure: 30, clarity: 25 });
  });
});

describe("несохранённая правка — вопрос «Выбросить правку?» при закрытии", () => {
  it("ничего не меняли — нет; сдвинули ползунок — да; вернули обратно — снова нет", () => {
    const start = startDraft(ITEM);
    expect(hasUnsavedEdit(ITEM, start, start)).toBe(false);
    const moved = { ...start, recipe: setGlobal(start.recipe, "exposure", 30) };
    expect(hasUnsavedEdit(ITEM, start, moved)).toBe(true);
    expect(hasUnsavedEdit(ITEM, start, { ...moved, recipe: setGlobal(moved.recipe, "exposure", 0) })).toBe(false);
  });

  it("изменили только кадр — да", () => {
    const start = startDraft(ITEM);
    expect(hasUnsavedEdit(ITEM, start, { ...start, frame: { left: 100, top: 0, width: 1500, height: 1200 } })).toBe(true);
  });

  it("«Продолжить правку»: открытая с прежним кадром и рецептом без новых изменений — нет; поверх неё изменили — да", () => {
    const start = startDraft(ITEM, { item: ITEM as unknown as FeedItem, frame: { left: 0, top: 0, width: 800, height: 600 }, recipe: { v: 2, global: { exposure: 20 } } });
    expect(hasUnsavedEdit(ITEM, start, { ...start })).toBe(false);
    expect(hasUnsavedEdit(ITEM, start, { ...start, recipe: setGlobal(start.recipe, "exposure", 40) })).toBe(true);
  });
});
