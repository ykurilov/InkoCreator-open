// Метки карты персонажа без схем: лента и просмотр берут их отсюда, не втягивая zod в стартовый код.

/** Метка генерации-склейки вместо id модели: по ней лента и просмотр узнают карту. В каталоге моделей её нет. */
export const CHARACTER_SHEET_MODEL_ID = "character-sheet";
export const CHARACTER_SHEET_LABEL = "Карта персонажа";

export const isCharacterSheet = (work: { modelId: string }) => work.modelId === CHARACTER_SHEET_MODEL_ID;
