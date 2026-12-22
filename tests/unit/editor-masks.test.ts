import { describe, expect, it } from "vitest";
import { MAX_MASK_PARTS, MAX_MASKS } from "@shared/photo-edit/controls";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";
import { ApiRequestError } from "@/lib/api";
import { areaMaskError } from "@/features/viewer/editor/masks/area-mask-text";
import { toScreen, toSource } from "@/features/viewer/editor/masks/geometry";
import {
  addMask,
  addPart,
  appendStroke,
  extendStroke,
  fillAreaIds,
  hasWaitingAreas,
  maskLabel,
  previewMasks,
  removeMask,
  removePart,
  setMaskAmount,
  setMaskLocal,
  shapeOf,
  toggleInvert,
  updatePart,
  waitingAreas,
} from "@/features/viewer/editor/masks/mask-draft";

// Выделения в «Редакторе» (specs/018-image-lightroom, этап 7): что делает экран с рецептом — новое выделение и его
// имя, части «добавить/вычесть», кисть, ползунки выделения; что уходит в живую картинку и на сервер. Пересчёт
// координат экрана в доли исходной: кадр и размер на экране не сдвигают выделение.

const EMPTY: EditRecipe = { v: 2 };
const SKY = { sky: "00000000-0000-4000-8000-0000000000aa" };

describe("выделения: добавить и назвать", () => {
  it("новое выделение выбрано, названо по виду; повтор вида — с номером", () => {
    const first = addMask(EMPTY, shapeOf("brush"))!;
    const second = addMask(first.recipe, shapeOf("brush"))!;
    const sky = addMask(second.recipe, shapeOf("sky", SKY))!;
    expect(sky.recipe.masks!.map(maskLabel)).toEqual(["Кисть", "Кисть 2", "Небо"]);
    expect(new Set(sky.recipe.masks!.map((mask) => mask.id)).size).toBe(3);
    expect(sky.recipe.masks![2]!.parts).toEqual([{ op: "add", kind: "ai", area: "sky", maskId: SKY.sky }]);
    expect(sky.id).toBe(sky.recipe.masks![2]!.id);
  });

  it("не больше 8 выделений — девятое не добавляется", () => {
    let recipe = EMPTY;
    for (let i = 0; i < MAX_MASKS; i++) recipe = addMask(recipe, shapeOf("linear"))!.recipe;
    expect(addMask(recipe, shapeOf("linear"))).toBeNull();
  });

  it("градиенты появляются сразу видимыми — их можно тянуть за ручки", () => {
    const linear = shapeOf("linear");
    const radial = shapeOf("radial");
    expect(linear.kind === "linear" && (linear.from.x !== linear.to.x || linear.from.y !== linear.to.y)).toBe(true);
    expect(radial).toMatchObject({ kind: "radial", inside: true });
  });
});

describe("выделения: что уходит в картинку и на сервер", () => {
  it("выделение без ползунков картинку не меняет и не сохраняется, но заливкой его видно", () => {
    const { recipe, id } = addMask(EMPTY, shapeOf("radial"))!;
    expect(normalizeRecipe(recipe).masks).toBeUndefined();
    expect(previewMasks(recipe).map((mask) => mask.id)).toEqual([id]);
  });

  it("кисть без штрихов — пока пустая: в картинку не идёт; после штриха — идёт", () => {
    const { recipe, id } = addMask(EMPTY, shapeOf("brush"))!;
    expect(previewMasks(recipe)).toEqual([]);
    const drawn = appendStroke(recipe, id, 0, { points: [0.1, 0.1, 0.2, 0.2], size: 0.05, feather: 50, flow: 100 });
    expect(previewMasks(drawn)).toHaveLength(1);
  });

  it("ползунок выделения: в шкале, целый; «без изменений» не пишется; сила и «Обратить» сохраняются", () => {
    let { recipe, id } = addMask(EMPTY, shapeOf("linear"))!;
    recipe = setMaskLocal(recipe, id, "exposure", 512.4);
    recipe = setMaskLocal(recipe, id, "contrast", 0);
    recipe = setMaskAmount(recipe, id, 60);
    recipe = toggleInvert(recipe, id);
    const saved = normalizeRecipe(recipe).masks![0]!;
    expect(saved.local).toEqual({ exposure: 400 });
    expect(saved).toMatchObject({ amount: 60, invert: true });
    expect(normalizeRecipe(toggleInvert(recipe, id)).masks![0]!.invert).toBeUndefined();
  });
});

describe("выделения: части", () => {
  it("к выделению можно добавить и вычесть; не больше 12 частей", () => {
    let { recipe, id } = addMask(EMPTY, shapeOf("sky", SKY))!;
    const added = addPart(recipe, id, shapeOf("brush"), "subtract")!;
    expect(added.index).toBe(1);
    recipe = added.recipe;
    expect(recipe.masks![0]!.parts[1]).toEqual({ op: "subtract", kind: "brush", strokes: [] });
    for (let i = 2; i < MAX_MASK_PARTS; i++) recipe = addPart(recipe, id, shapeOf("linear"), "add")!.recipe;
    expect(addPart(recipe, id, shapeOf("linear"), "add")).toBeNull();
  });

  it("ручки градиента двигают его часть; убрать последнюю часть — убрать выделение", () => {
    let { recipe, id } = addMask(EMPTY, shapeOf("linear"))!;
    recipe = updatePart(recipe, id, 0, { kind: "linear", from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 } });
    expect(recipe.masks![0]!.parts[0]).toEqual({ op: "add", kind: "linear", from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 } });
    expect(removePart(recipe, id, 0).masks).toBeUndefined();
    expect(removeMask(recipe, id).masks).toBeUndefined();
  });
});

describe("кисть", () => {
  it("точка штриха пишется, только если кисть сдвинулась хотя бы на четверть размера", () => {
    const stroke = { points: [0.5, 0.5], size: 0.1, feather: 50, flow: 100 };
    // Картинка 2:1: по ширине доля 0.01 — это 0.01 длинной стороны, меньше четверти размера.
    expect(extendStroke(stroke, { x: 0.51, y: 0.5 }, 2).points).toHaveLength(2);
    expect(extendStroke(stroke, { x: 0.53, y: 0.5 }, 2).points).toEqual([0.5, 0.5, 0.53, 0.5]);
    // По высоте у 2:1 доля 0.05 — это 0.025 длинной стороны: уже четверть.
    expect(extendStroke(stroke, { x: 0.5, y: 0.55 }, 2).points).toHaveLength(4);
  });
});

describe("координаты: экран ↔ доли исходной", () => {
  const rect = { left: 100, top: 50, width: 400, height: 300 };
  const size = { width: 2000, height: 1500 };
  const frame = { left: 1000, top: 750, width: 1000, height: 750 };

  it("точка на кадре на экране — доля исходной, а не кадра", () => {
    expect(toSource({ x: 100, y: 50 }, rect, frame, size)).toEqual({ x: 0.5, y: 0.5 });
    expect(toSource({ x: 500, y: 350 }, rect, frame, size)).toEqual({ x: 1, y: 1 });
  });

  it("обратно — та же точка экрана", () => {
    const back = toScreen({ x: 0.75, y: 0.6 }, rect, frame, size);
    expect(toSource(back, rect, frame, size)).toEqual({ x: 0.75, y: 0.6 });
  });
});

describe("выделение нейросетью: ожидание и ошибки", () => {
  it("пока маска считается, часть ждёт без файла; готовый файл встаёт во все ждущие части своей области", () => {
    let { recipe, id } = addMask(EMPTY, shapeOf("sky"))!;
    recipe = addPart(recipe, id, shapeOf("sky"), "subtract")!.recipe;
    expect(waitingAreas(recipe.masks![0]!)).toEqual(["sky"]);
    const filled = fillAreaIds(recipe, { sky: "s-1" });
    expect(filled.masks![0]!.parts.map((part) => part.kind === "ai" && part.maskId)).toEqual(["s-1", "s-1"]);
    expect(waitingAreas(filled.masks![0]!)).toEqual([]);
    expect(fillAreaIds(filled, { sky: "s-1" })).toBe(filled);
  });

  it("ошибки выделения — простыми словами; повторить можно только то, что может пройти", () => {
    const failure = (status: number, error: string) => new ApiRequestError(status, { error, message: "x" } as never);
    expect(areaMaskError(failure(503, "unavailable"))).toEqual({
      text: "Это выделение сейчас недоступно. Кисть и градиенты работают",
      retry: false,
      unavailable: true,
      code: "unavailable",
    });
    expect(areaMaskError(failure(502, "mask_failed")).retry).toBe(true);
    expect(areaMaskError(failure(422, "not_image")).retry).toBe(false);
    expect(areaMaskError(new Error("Нет связи с сервером")).text).toBe("Нет связи с сервером");
  });

  it("hasWaitingAreas: истина, пока в рецепте есть незагруженная AI-часть (idle/loading/ready до заполнения), и ложь при error/empty или без AI-частей в рецепте", () => {
    expect(hasWaitingAreas(EMPTY, { sky: { status: "loading" } })).toBe(false);

    // Обычная геометрическая маска — не ждёт, даже если небо предзагружается в фоне.
    const radial = addMask(EMPTY, shapeOf("radial"))!.recipe;
    expect(hasWaitingAreas(radial, { sky: { status: "loading" } })).toBe(false);

    // К геометрической маске добавили AI-часть (sky) — пока она ищется, сохранять нельзя.
    const mixed = addPart(radial, radial.masks![0]!.id, shapeOf("sky"), "subtract")!.recipe;
    expect(hasWaitingAreas(mixed, { sky: { status: "loading" } })).toBe(true);
    expect(hasWaitingAreas(mixed, { sky: { status: "idle" } })).toBe(true);
    expect(hasWaitingAreas(mixed, { sky: { status: "ready" } })).toBe(true);

    // Если поиск уже завершился ошибкой или область не нашлась — ждать больше нечего.
    expect(hasWaitingAreas(mixed, { sky: { status: "error" } })).toBe(false);
    expect(hasWaitingAreas(mixed, { sky: { status: "empty" } })).toBe(false);

    // Когда maskId встал в рецепт, ожидание закончено.
    const filled = fillAreaIds(mixed, { sky: "s-1" });
    expect(hasWaitingAreas(filled, { sky: { status: "ready" } })).toBe(false);
  });
});
