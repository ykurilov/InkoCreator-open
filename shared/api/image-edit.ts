import { z } from "zod";
import { COLOR_CONTROLS, type ColorControlId } from "../color.ts";
import { cropFrameSchema } from "./crop.ts";
import { editRecipeSchema } from "./edit-recipe.ts";
import { feedItemSchema } from "./feed.ts";

export { BACKGROUND_LABEL, COLOR_MODEL_ID, isBackgroundRemoval, isColorEdit, isImageEdit, isLayersEdit, LAYERS_LABEL, PROCESS_LABEL } from "./edit-kinds.ts";

const controlSchema = (c: (typeof COLOR_CONTROLS)[number]) =>
  z.number().int().min(c.min).max(c.max).optional().describe(`${c.label}: ${c.min} — ${c.low}, ${c.max} — ${c.high}`);

export const colorSettingsSchema = z.object(
  Object.fromEntries(COLOR_CONTROLS.map((c) => [c.id, controlSchema(c)])) as Record<ColorControlId, ReturnType<typeof controlSchema>>,
);

export const imageEditRequestSchema = z.object({
  clientId: z.uuid(),
  sourceResultId: z.uuid(),
  frame: cropFrameSchema.optional(),
  color: colorSettingsSchema.optional(),
  recipe: editRecipeSchema.optional(),
});
export type ImageEditRequest = z.infer<typeof imageEditRequestSchema>;

export const imageEditResponseSchema = z.object({ result: feedItemSchema });
export type ImageEditResponse = z.infer<typeof imageEditResponseSchema>;
