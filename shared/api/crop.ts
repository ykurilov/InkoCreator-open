import { z } from "zod";
import { feedItemSchema } from "./feed.ts";
import { CROP_RATIO_IDS } from "../crop.ts";

export { CROP_LABEL, CROP_MODEL_ID, isCrop } from "./edit-kinds.ts";

const pixels = z.number().int().min(0);
export const cropFrameSchema = z.object({ left: pixels, top: pixels, width: pixels.min(1), height: pixels.min(1) });
export const cropRequestSchema = z.object({ clientId: z.uuid(), sourceResultId: z.uuid(), frame: cropFrameSchema });
export type CropRequest = z.infer<typeof cropRequestSchema>;
export const cropResponseSchema = z.object({ result: feedItemSchema });
export type CropResponse = z.infer<typeof cropResponseSchema>;

const share = (what: string) => z.number().min(0).max(1).describe(what);
const faceCropSchema = z.object({
  kind: z.literal("face"),
  zoom: z.number().min(1).max(2.5).optional().describe("свобода кадра вокруг лица: 1 — от волос до шеи, больше — свободнее, видно плечи и фон. Без него 1"),
  aspect: z.enum(CROP_RATIO_IDS).optional().describe("пропорции кадра «ширина:высота». Без них 4:5"),
});
const areaCropSchema = z.object({
  kind: z.literal("area"),
  left: share("левый край кадра, доля ширины картинки: 0 — левый край картинки"),
  top: share("верхний край кадра, доля высоты картинки: 0 — верх картинки"),
  width: share("ширина кадра, доля ширины картинки"),
  height: share("высота кадра, доля высоты картинки"),
});

export const cropImageInputSchema = z.object({
  resultId: z.uuid().optional().describe("id работы из ленты (find_works, view_result, открытая работа)"),
  referenceId: z.uuid().optional().describe("id загруженной картинки (view_my_uploads, референс из панели промпта)"),
  frame: z.discriminatedUnion("kind", [faceCropSchema, areaCropSchema]).describe("face — крупный план по найденному лицу; area — область, которую ты задаёшь сам, глядя на картинку"),
  replacesResultId: z.uuid().optional().describe("resultId твоей неудачной обрезки, которую эта заменяет: она уберётся из ленты. Только при своей переделке после проверки"),
});
export type CropImageInput = z.infer<typeof cropImageInputSchema>;

export type CropImageOutput =
  | { status: "ok"; resultId: string; width: number; height: number; frame: { left: number; top: number; width: number; height: number }; source: { width: number; height: number }; replaced?: boolean }
  | { status: "error"; code: "bad_input" | "not_found" | "not_image" | "face_not_found" | "too_small" | "whole_image"; message: string };
