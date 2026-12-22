// Правка «Редактора»: планирование (planEdit), загрузка масок (loadEditAreas) и рендер (renderEdit).
import { CROP_LABEL, CROP_MODEL_ID } from "@shared/api/crop";
import { COLOR_MODEL_ID, PROCESS_LABEL } from "@shared/api/image-edit";
import { changedColor, isNeutralColor, normalizeColor, type ColorSettings } from "@shared/color";
import { clampCropFrame, isWholeImage, type CropFrame } from "@shared/crop";
import type { AreaMaskImages } from "@shared/photo-edit/masks";
import { aiMaskIdsOf, isNeutralRecipe, normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";
import type { AppDeps } from "../deps.ts";
import { readAreaMask } from "../masks/index.ts";
import { drawableAnnotations } from "./annotate.ts";
import { EditImageError, editImageFile, imageSizeOf } from "./pixels.ts";
import { loadEditSource, notImage, saveEditWork, sourceIdOf, type EditOrigin, type EditSource, type EditWork, type LoadedSource, type SourceError } from "./works.ts";

export type EditAsk = { frame?: CropFrame; color?: Partial<ColorSettings>; recipe?: EditRecipe };
export type EditError = SourceError | { status: "error"; code: "too_small" | "nothing_to_change" | "mask_not_found"; message: string };
export type EditDone = {
  status: "ok"; resultId: string; width: number; height: number;
  color: Partial<ColorSettings>; recipe: EditRecipe | null; frame: CropFrame | null; file: Buffer;
};
export type EditPlan = {
  frame: CropFrame | null; color: ColorSettings | null; recipe: EditRecipe | null;
  width: number; height: number; work: Omit<EditWork, "file">;
};

export async function planEdit(loaded: LoadedSource, sourceId: string, ask: EditAsk): Promise<EditPlan | EditError> {
  let frame: CropFrame | null = null, color: ColorSettings | null = null, recipe: EditRecipe | null = null;
  let size;
  try {
    size = await imageSizeOf(loaded.data);
  } catch (error) {
    if (error instanceof EditImageError) return notImage(sourceId);
    throw error;
  }
  if (ask.frame) {
    frame = clampCropFrame(ask.frame, size);
    if (!frame) return { status: "error", code: "too_small", message: "Кадр слишком мелкий или мимо картинки" };
    if (isWholeImage(frame, size)) frame = null;
  }
  if (ask.recipe) {
    const { annotations, ...rest } = normalizeRecipe(ask.recipe);
    const notes = drawableAnnotations(annotations, size);
    const normal: EditRecipe = notes ? { ...rest, annotations: notes } : rest;
    recipe = isNeutralRecipe(normal) ? null : normal;
  } else if (ask.color) {
    const normal = normalizeColor(ask.color);
    color = isNeutralColor(normal) ? null : normal;
  }
  if (!frame && !color && !recipe) return { status: "error", code: "nothing_to_change", message: "Настройки без изменений: сохранять нечего" };
  return {
    frame, color, recipe, width: frame?.width ?? size.width, height: frame?.height ?? size.height,
    work: {
      modelId: color || recipe ? COLOR_MODEL_ID : CROP_MODEL_ID,
      params: { ...(frame ? { crop: frame } : {}), ...(color ? { color: changedColor(color) } : {}), ...(recipe ? { recipe } : {}) },
      label: recipe || color ? PROCESS_LABEL : CROP_LABEL,
    },
  };
}

export async function loadEditAreas(deps: AppDeps, userId: string, recipe: EditRecipe | null): Promise<{ status: "ok"; areas: AreaMaskImages } | EditError> {
  const areas: Record<string, NonNullable<AreaMaskImages[string]>> = {};
  for (const maskId of recipe ? aiMaskIdsOf(recipe) : []) {
    const image = await readAreaMask(deps, userId, maskId);
    if (!image) return { status: "error", code: "mask_not_found", message: `Выделение ${maskId} не найдено среди своих` };
    areas[maskId] = image;
  }
  return { status: "ok", areas };
}

export async function prepareEdit(
  deps: AppDeps,
  userId: string,
  source: EditSource,
  ask: EditAsk,
  options: { includeDeleted?: boolean } = {},
): Promise<{ loaded: LoadedSource; plan: EditPlan; areas: AreaMaskImages } | EditError> {
  const loaded = await loadEditSource(deps, userId, source, options);
  if ("status" in loaded) return loaded;
  const plan = await planEdit(loaded, sourceIdOf(source), ask);
  if ("status" in plan) return plan;
  const found = await loadEditAreas(deps, userId, plan.recipe);
  if (found.status === "error") return found;
  return { loaded, plan, areas: found.areas };
}

export async function renderEdit(data: Buffer, plan: EditPlan, areas: AreaMaskImages): Promise<Buffer> {
  const { frame, color, recipe } = plan;
  return (await editImageFile(data, { ...(frame ? { frame } : {}), ...(color ? { color } : {}), ...(recipe ? { recipe, areas } : {}) })).data;
}

export async function editLoadedToWork(
  deps: AppDeps, userId: string, loaded: LoadedSource, sourceId: string, ask: EditAsk, origin: EditOrigin,
): Promise<EditDone | EditError> {
  const plan = await planEdit(loaded, sourceId, ask);
  if ("status" in plan) return plan;
  const found = await loadEditAreas(deps, userId, plan.recipe);
  if (found.status === "error") return found;
  let file: Buffer;
  try {
    file = await renderEdit(loaded.data, plan, found.areas);
  } catch (error) {
    if (error instanceof EditImageError) return notImage(sourceId);
    throw error;
  }
  const saved = await saveEditWork(deps, userId, loaded, { ...plan.work, file }, origin);
  return { status: "ok", ...saved, color: plan.color ? changedColor(plan.color) : {}, recipe: plan.recipe, frame: plan.frame, file };
}

export async function editToWork(deps: AppDeps, userId: string, source: EditSource, ask: EditAsk, origin: EditOrigin): Promise<EditDone | EditError> {
  const loaded = await loadEditSource(deps, userId, source);
  if ("status" in loaded) return loaded;
  return editLoadedToWork(deps, userId, loaded, sourceIdOf(source), ask, origin);
}
