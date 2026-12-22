import { z } from "zod";
import { feedItemSchema } from "./feed.ts";

export { isLayersEdit, LAYERS_LABEL, LAYERS_MODEL_ID } from "./edit-kinds.ts";

export const svgLayersQuerySchema = z.object({ sourceResultId: z.uuid(), clientId: z.uuid() });
export const svgLayersResponseSchema = z.object({ result: feedItemSchema });
export type SvgLayersResponse = z.infer<typeof svgLayersResponseSchema>;

const layerKey = z.string().min(1).max(40);
export const editSvgLayersInputSchema = z.object({
  resultId: z.uuid().describe("id SVG-работы из ленты"),
  list: z.boolean().optional().describe("true — только список слоёв и строк текста с их ключами, без новой работы"),
  hide: z.array(layerKey).max(200).optional().describe("ключи слоёв, которые спрятать"),
  show: z.array(layerKey).max(200).optional().describe("ключи спрятанных слоёв, которые показать"),
  moves: z.array(z.object({ key: layerKey, x: z.number().min(-100_000).max(100_000), y: z.number().min(-100_000).max(100_000) })).max(200).optional().describe("сдвиг слоя в единицах рисунка: его ширина и высота — в списке; x вправо, y вниз"),
  texts: z.array(z.object({ key: layerKey, text: z.string().max(2000) })).max(200).optional().describe("новый текст строки по её ключу из списка"),
  replacesResultId: z.uuid().optional().describe("resultId твоей неудачной правки слоёв, которую эта заменяет: она уберётся из ленты"),
});
export type EditSvgLayersInput = z.infer<typeof editSvgLayersInputSchema>;

export type AgentSvgLayer = { key: string; name: string; hidden: boolean; texts: { key: string; text: string }[] };
export type EditSvgLayersOutput =
  | { status: "layers"; width: number; height: number; layers: AgentSvgLayer[] }
  | { status: "ok"; resultId: string; replaced?: boolean }
  | { status: "error"; code: "bad_input" | "nothing_to_change" | "not_found" | "not_svg" | "bad_svg" | "no_layers" | "foreign_image"; message: string };
