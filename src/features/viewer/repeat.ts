import { isImageEdit } from "@shared/api/edit-kinds";
import type { FeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";

export const BRUSH_EDIT_REPEAT_REFUSAL = "У правки кистью нет «Повторить»: ещё вариант даст «Править кистью» на исходной картинке";
const isBrushEdit = (item: FeedItem) => item.kind === "image" && item.brushEdit === true;
const upscaleSourceGone = (item: FeedItem, details: GenerationDetails | undefined) =>
  item.kind === "image" && item.upscale !== undefined && (item.upscale.sourceResultId === null || (details !== undefined && details.upscale?.source == null));

export function canRepeatWork(item: FeedItem, details: GenerationDetails | undefined): boolean {
  const source = details?.upscale?.source;
  return !isImageEdit(item) && !isBrushEdit(item) && !upscaleSourceGone(item, details) && !(source && isBrushEdit(source));
}

export const repeatRefusal = (generation: Pick<GenerationDetails, "params">): string | null =>
  generation.params.kind !== "video" && "edit" in generation.params && generation.params.edit != null ? BRUSH_EDIT_REPEAT_REFUSAL : null;
