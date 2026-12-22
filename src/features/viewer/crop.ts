import type { FeedItem } from "@shared/api/feed";
import type { CropFrame } from "@shared/crop";
import { canBrushEdit } from "./brush-edit";
import { pixelFrame } from "./crop-frame";

// Кадр: кадр готовой картинки — новая работа в ленте, бесплатно, оригинал остаётся. Сохраняет
// «Редактор» (image-editor.ts) вместе с цветом.

/** Править в «Редакторе» можно готовую растровую картинку: не видео, не SVG и не GIF. */
export const canCrop = canBrushEdit;

/** Кадр в целых пикселях, который уйдёт на сервер; рамка мельче предела — null. */
export const cropFrameOf = (item: FeedItem, frame: CropFrame) => pixelFrame(frame, { width: item.width, height: item.height });
