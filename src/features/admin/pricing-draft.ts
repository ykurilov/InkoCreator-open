import type { AdminPricing, ElevenLabsPricingResponse } from "@shared/api/key-sets";
import { IMAGE_EL_MODELS, MODELS } from "@shared/catalog";
import type { ElevenLabsPriceTable } from "@shared/elevenlabs-prices";
import { studioCreditsOf } from "@shared/price-calc";
import { VIDEO_EL_MODELS, videoCatalog } from "@shared/video-models";
import { videoPriceOf } from "@shared/video-pricing";
import type { VideoModel, VideoRate } from "@shared/video-types";
import { markupText } from "./markup";

export type RateDraft = { markupInput: string; synced: AdminPricing };

export function syncRateDraft(current: RateDraft, incoming: AdminPricing): RateDraft {
  return {
    markupInput: current.markupInput !== markupText(current.synced.priceMarkup) ? current.markupInput : markupText(incoming.priceMarkup),
    synced: incoming,
  };
}

export type ElevenLabsEffective = ElevenLabsPricingResponse["effective"];
export type ElevenLabsDraft = { working: ElevenLabsEffective; texts: Record<string, string>; invalid: Set<string>; synced: ElevenLabsEffective };

export function syncElevenLabsDraft(current: ElevenLabsDraft, incoming: ElevenLabsEffective): ElevenLabsDraft {
  if (JSON.stringify(current.working) !== JSON.stringify(current.synced) || Object.keys(current.texts).length > 0 || current.invalid.size > 0) return current;
  return { working: structuredClone(incoming), texts: {}, invalid: new Set(), synced: incoming };
}

export const QUALITY_LABELS: Record<string, string> = {
  standard: "стандарт",
  low: "Черновик",
  medium: "Обычное",
  high: "Высокое",
  max: "Максимум",
};

export type PriceModelInfo = {
  elModel: string;
  name: string;
  kind: "image" | "video";
  modelId?: string;
  videoModel?: VideoModel;
};

let cachedModelMap: Map<string, PriceModelInfo> | null = null;

export function getElModelMap(): Map<string, PriceModelInfo> {
  if (cachedModelMap) return cachedModelMap;
  const map = new Map<string, PriceModelInfo>();
  for (const model of MODELS) {
    const elModel = IMAGE_EL_MODELS[model.id];
    if (elModel) map.set(elModel, { elModel, name: model.name, kind: "image", modelId: model.id });
  }
  for (const model of videoCatalog) {
    const elModel = VIDEO_EL_MODELS[model.id];
    if (elModel) map.set(elModel, { elModel, name: model.name, kind: "video", modelId: model.id, videoModel: model });
  }
  cachedModelMap = map;
  return map;
}

export type PriceCell = {
  key: string;
  model: string;
  kind: "image" | "video";
  isReference?: boolean;
  variant: string;
  unit: string;
  read(table: ElevenLabsPriceTable | ElevenLabsEffective): number | undefined;
  write(table: ElevenLabsEffective, value: number): void;
};

export function cellsOf(table: ElevenLabsEffective): PriceCell[] {
  const cells: PriceCell[] = [];
  for (const [model, price] of Object.entries(table.images)) {
    for (const [quality, byRes] of Object.entries(price.credits)) {
      for (const [res, byAspect] of Object.entries(byRes)) {
        for (const aspect of Object.keys(byAspect)) {
          cells.push({
            key: `img|${model}|${quality}|${res}|${aspect}`,
            model,
            kind: "image",
            unit: "за картинку",
            variant: `${QUALITY_LABELS[quality] ?? quality} · ${res}${aspect === "*" ? "" : ` · ${aspect}`}`,
            read: (s) => s.images[model]?.credits[quality]?.[res]?.[aspect],
            write: (t, v) => void (t.images[model]!.credits[quality]![res]![aspect] = v),
          });
        }
      }
    }
    cells.push({
      key: `ref|${model}`,
      model,
      kind: "image",
      isReference: true,
      variant: "за каждый референс",
      unit: "за референс",
      read: (s) => s.images[model]?.perReferenceCredits,
      write: (t, v) => void (t.images[model]!.perReferenceCredits = v),
    });
  }
  for (const [model, rates] of Object.entries(table.videos)) {
    rates.forEach((r, i) =>
      cells.push({
        key: `vid|${model}|${i}`,
        model,
        kind: "video",
        unit: "за секунду",
        variant: `${r.resolution}${r.sound === null ? "" : r.sound ? " · со звуком" : " · без звука"}`,
        read: (s) => s.videos[model]?.[i]?.creditsPerSecond,
        write: (t, v) => void (t.videos[model]![i]!.creditsPerSecond = v),
      }),
    );
  }
  return cells;
}

export type DraftSummary = {
  /** Модели, где тариф в черновике отличается от встроенной таблицы ElevenLabs. */
  customModels: Set<string>;
  /** Модели, где есть несохранённые правки относительно сохранённых на сервере (или ошибка ввода). */
  unsavedModels: Set<string>;
  /** Модели, в которых есть невалидные поля. */
  invalidModels: Set<string>;
  /** Количество несохранённых строк (отличаются от серверных или содержат ошибку ввода). */
  unsavedCellCount: number;
  /** Первая строка с ошибкой ввода (для быстрого перехода). */
  firstInvalidCell: PriceCell | null;
};

export function summarizeDraftChanges(
  cells: readonly PriceCell[],
  working: ElevenLabsEffective,
  saved: ElevenLabsEffective,
  defaults: ElevenLabsPriceTable,
  invalid: ReadonlySet<string>,
): DraftSummary {
  const customModels = new Set<string>();
  const unsavedModels = new Set<string>();
  const invalidModels = new Set<string>();
  let unsavedCellCount = 0;
  let firstInvalidCell: PriceCell | null = null;

  for (const cell of cells) {
    const base = cell.read(defaults);
    const serverVal = cell.read(saved);
    const currentVal = cell.read(working);
    const isInvalid = invalid.has(cell.key);
    const isCustom = base !== undefined && currentVal !== base;
    const isUnsaved = isInvalid || currentVal !== serverVal;

    if (isCustom) customModels.add(cell.model);
    if (isUnsaved) {
      unsavedModels.add(cell.model);
      unsavedCellCount += 1;
    }
    if (isInvalid) {
      invalidModels.add(cell.model);
      if (!firstInvalidCell) firstInvalidCell = cell;
    }
  }

  return { customModels, unsavedModels, invalidModels, unsavedCellCount, firstInvalidCell };
}

/** Минимальная клиентская цена модели (в кредитах студии) по основным тарифам (без референсов). */
export function modelMinClientPrice(cells: readonly PriceCell[], working: ElevenLabsEffective, markup: number): number | null {
  let minEl = Infinity;
  for (const cell of cells) {
    if (cell.isReference) continue;
    const val = cell.read(working);
    if (val !== undefined && val > 0 && val < minEl) minEl = val;
  }
  return Number.isFinite(minEl) ? studioCreditsOf(minEl, markup) : null;
}

/** Быстрые варианты длительности видео для примера заказа. */
export function videoSampleDurations(duration: VideoModel["duration"]): number[] {
  if ("values" in duration) {
    const vals = [...new Set(duration.values)].sort((a, b) => a - b);
    if (vals.length <= 4) return vals;
    const picks = [vals[0]!, vals[Math.floor(vals.length / 3)]!, vals[Math.floor((2 * vals.length) / 3)]!, vals[vals.length - 1]!];
    return [...new Set(picks)];
  }
  const { min, max } = duration;
  const preferred = [5, 8, 10, 15].filter((d) => d >= min && d <= max);
  if (preferred.length >= 2) return preferred.slice(0, 3);
  const fallback = [min, Math.round((min + max) / 2), max].filter((d) => d >= min && d <= max);
  return [...new Set(fallback)].sort((a, b) => a - b);
}

/** Честный расчёт стоимости одного видеозаказа через videoPriceOf по текущим (черновым) ставкам. */
export function calculateVideoOrderPrice(
  videoModel: VideoModel,
  workingRates: readonly VideoRate[],
  rateIndex: number,
  duration: number,
  markup: number,
): number | null {
  const rate = workingRates[rateIndex] ?? workingRates[0];
  if (!rate) return null;
  const modelWithRates: VideoModel = { ...videoModel, rates: [...workingRates] };
  return videoPriceOf(
    modelWithRates,
    { resolution: rate.resolution, duration, sound: rate.sound ?? false, count: 1 },
    markup,
  ).perVariant;
}
