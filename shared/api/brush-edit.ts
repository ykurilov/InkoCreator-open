import { z } from "zod";
import { MAX_ANNOTATIONS } from "../photo-edit/annotations.ts";
import { annotationSchema } from "./edit-recipe.ts";

const MASK_MAX_CHARS = 1_500_000;

export const editRequestSchema = z
  .object({
    clientId: z.uuid(),
    sourceResultId: z.uuid(),
    action: z.enum(["edit", "remove"]).default("edit"),
    prompt: z.string().trim().max(8000).default(""),
    referenceIds: z.array(z.uuid()).max(16).default([]),
    modelId: z.string().min(1),
    quality: z.string().optional(),
    resolution: z.string().min(1),
    count: z.number().int().min(1).max(4),
    keepRest: z.boolean(),
    mask: z.string().startsWith("data:image/png;base64,").max(MASK_MAX_CHARS),
    annotations: z.array(annotationSchema).max(MAX_ANNOTATIONS).optional(),
    notesOnly: z.boolean().optional(),
    expectedPrice: z.number().int().nonnegative(),
  })
  .superRefine((v, ctx) => {
    if (v.action === "edit" && v.prompt.length === 0 && !v.annotations?.length) {
      ctx.addIssue({ code: "custom", path: ["prompt"], message: "Напишите, что сделать в выделенном" });
    }
  });
export type EditRequest = z.infer<typeof editRequestSchema>;

export const MAX_EDIT_AREAS = 8;

const share = z.number().min(0).max(1);
export const editAreaRectSchema = z
  .object({
    top: share.describe("верхний край, доля высоты кадра от 0 до 1"),
    left: share.describe("левый край, доля ширины кадра от 0 до 1"),
    bottom: share.describe("нижний край, доля высоты; больше top"),
    right: share.describe("правый край, доля ширины; больше left"),
  })
  .describe("прямоугольник в долях кадра");
export type EditAreaRect = z.infer<typeof editAreaRectSchema>;

export const quoteImageEditInputSchema = z.object({
  resultId: z.uuid().describe("id готовой картинки из ленты"),
  action: z.enum(["edit", "remove"]).optional().describe("edit — сделать написанное в prompt (по умолчанию); remove — убрать то, что в областях, без prompt"),
  prompt: z.string().trim().max(8000).optional().describe("что сделать в областях; у remove не нужен. В edit_image_area — тот же текст, что в quote_image_edit"),
  areas: z.array(editAreaRectSchema).min(1).max(MAX_EDIT_AREAS).optional().describe("области правки — прямоугольники в долях картинки; нет — вся картинка (только edit)"),
  modelId: z.string().min(1).describe("модель, которая умеет править по картинке"),
  quality: z.string().optional().describe("качество из списка модели; без поля — качество модели по умолчанию"),
  resolution: z.string().min(1).describe("разрешение из списка модели"),
  count: z.number().int().min(1).max(4).optional().describe("сколько вариантов; без поля — 1"),
  keepRest: z.boolean().optional().describe("без поля — true: вне областей остаются пиксели оригинала в точности"),
});
export type QuoteImageEditInput = z.infer<typeof quoteImageEditInputSchema>;

export const imageEditInputSchema = quoteImageEditInputSchema.extend({
  expectedPrice: z.number().int().nonnegative().describe("цена из quote_image_edit"),
});
export type ImageEditInput = z.infer<typeof imageEditInputSchema>;

export type QuoteImageEditOutput =
  | { status: "quote"; price: number }
  | { status: "error"; code: "not_found" | "invalid_params"; message: string };
