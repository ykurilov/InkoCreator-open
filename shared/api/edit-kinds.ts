// Метки точных правок «Редактора» вместо id модели — без схем запросов: их читают лента, которая грузятся
// на старте. Схемы — в crop.ts и image-edit.ts.

/** Метка генерации-обрезки вместо id модели: по ней лента и просмотр узнают кадр. В каталоге моделей её нет. */
export const CROP_MODEL_ID = "crop";
export const CROP_LABEL = "Кадрирование";

/** Метка генерации с правкой цвета (и, может быть, кадром) вместо id модели. Только кадр — CROP_MODEL_ID. */
export const COLOR_MODEL_ID = "color";
/** Подпись любой правки цвета и рецептом, в том числе старых работ 017. Только кадр — CROP_LABEL. */
export const PROCESS_LABEL = "Обработка";

/** Метка работы из «Слоёв» — правки SVG по слоям (сдвиг, скрыть, текст) вместо id модели. */
export const LAYERS_MODEL_ID = "svg-layers";
export const LAYERS_LABEL = "Слои";

/** Метка старых работ «Убрать фон» (read-only совместимость для ленты). */
export const BACKGROUND_MODEL_ID = "background-removal";
export const BACKGROUND_LABEL = "Без фона";

export const isCrop = (work: { modelId: string }) => work.modelId === CROP_MODEL_ID;
export const isColorEdit = (work: { modelId: string }) => work.modelId === COLOR_MODEL_ID;
export const isLayersEdit = (work: { modelId: string }) => work.modelId === LAYERS_MODEL_ID;
export const isBackgroundRemoval = (work: { modelId: string }) => work.modelId === BACKGROUND_MODEL_ID;
/** Точная правка из «Редактора», «Слоёв», «Убрать фон»: «Повторить» у неё нет, подробности — свои. */
export const isImageEdit = (work: { modelId: string }) =>
  work.modelId === CROP_MODEL_ID || work.modelId === COLOR_MODEL_ID || work.modelId === LAYERS_MODEL_ID || work.modelId === BACKGROUND_MODEL_ID;
