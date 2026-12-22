import { findModel } from "./catalog.ts";
import { videoModelName } from "./video-models.ts";

/** Название модели, как его видят в студии; модели нет в каталоге — служебное имя как есть. */
export function modelDisplayName(modelId: string): string {
  return findModel(modelId)?.name ?? videoModelName(modelId) ?? modelId;
}
