// Расчёт цен картинок в кредитах студии из кредитов ElevenLabs (без таблицы чисел — таблица в elevenlabs-prices.ts).

// Один кредит ElevenLabs равен одному кредиту студии. Старые множители не применяются.
export const STUDIO_CREDITS_PER_EL_CREDIT = 1;
export const studioCreditsOf = (elCredits: number, _legacyMarkup?: number): number =>
  elCredits > 0 ? Math.ceil(elCredits) : 0;

export type PriceInput = {
  model: string;
  quality?: string;
  resolution: string;
  aspect: string;
  referenceCount: number;
};

export const NO_QUALITY = "standard";

/** Цена модели в кредитах ElevenLabs: base[quality][resolution][aspect] (или «*» — любая пропорция) + perReferenceCredits за референс. */
export type ModelPrice = {
  base: Record<string, Record<string, Record<string, number>>>;
  perReferenceCredits: number;
};

export type PriceTable = {
  version: string;
  models: Record<string, ModelPrice>;
};

const AUTO = "auto";

function baseCell(model: ModelPrice, input: PriceInput): number | undefined {
  const row = model.base[input.quality ?? NO_QUALITY]?.[input.resolution];
  if (!row) return undefined;
  if (input.aspect === AUTO) {
    const cells = Object.values(row);
    return cells.length === 0 ? undefined : Math.max(...cells);
  }
  return row[input.aspect] ?? row["*"];
}

export function priceOf(input: PriceInput, markup: number, table: PriceTable): number {
  const model = table.models[input.model];
  if (!model) throw new Error(`Нет цены для модели ${input.model}`);
  const cell = baseCell(model, input);
  if (cell === undefined) {
    throw new Error(`Нет цены: ${input.model} ${input.quality ?? NO_QUALITY} ${input.resolution} ${input.aspect}`);
  }
  const elCredits = cell + input.referenceCount * model.perReferenceCredits;
  return studioCreditsOf(elCredits, markup);
}
