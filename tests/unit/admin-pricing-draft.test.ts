import { describe, expect, it } from "vitest";
import type { AdminPricing, ElevenLabsPricingResponse } from "@shared/api/key-sets";
import type { ElevenLabsPriceTable } from "@shared/elevenlabs-prices";
import { videoCatalog } from "@shared/video-models";
import {
  calculateVideoOrderPrice,
  cellsOf,
  getElModelMap,
  modelMinClientPrice,
  QUALITY_LABELS,
  summarizeDraftChanges,
  syncElevenLabsDraft,
  syncRateDraft,
  videoSampleDurations,
} from "@/features/admin/pricing-draft";

// Синхронизация черновиков на вкладке «Цены»: фоновое обновление данных не затирает несохранённый ввод,
// а чистая форма обновляется под свежие значения сервера.

describe("syncRateDraft", () => {
  const base: AdminPricing = { priceMarkup: 1.5 };
  const serverUpdated: AdminPricing = { priceMarkup: 2 };

  it("чистую форму обновляет под свежие значения сервера", () => {
    const result = syncRateDraft(
      { markupInput: "1,5", synced: base },
      serverUpdated,
    );
    expect(result.markupInput).toBe("2");
    expect(result.synced).toEqual(serverUpdated);
  });

  it("не затирает несохранённый ввод админа при фоновом обновлении", () => {
    const result = syncRateDraft(
      { markupInput: "3", synced: base },
      serverUpdated,
    );
    expect(result.markupInput).toBe("3");
    expect(result.synced).toEqual(serverUpdated);
  });
});

describe("syncElevenLabsDraft", () => {
  const effectiveA: ElevenLabsPricingResponse["effective"] = {
    version: "v1",
    images: { "model-a": { credits: { standard: { "1K": { "*": 100 } } }, perReferenceCredits: 10 } },
    videos: {},
  };
  const effectiveB: ElevenLabsPricingResponse["effective"] = {
    version: "v2",
    images: { "model-a": { credits: { standard: { "1K": { "*": 150 } } }, perReferenceCredits: 10 } },
    videos: {},
  };

  it("чистую таблицу обновляет под новую версию с сервера", () => {
    const result = syncElevenLabsDraft(
      { working: structuredClone(effectiveA), texts: {}, invalid: new Set(), synced: effectiveA },
      effectiveB,
    );
    expect(result.working).toEqual(effectiveB);
    expect(result.synced).toEqual(effectiveB);
  });

  it("при наличии несохранённых правок или текста ввода не затирает черновик", () => {
    const edited = structuredClone(effectiveA);
    edited.images["model-a"]!.credits.standard!["1K"]!["*"] = 220;

    const withEditedNumber = syncElevenLabsDraft(
      { working: edited, texts: { "img|model-a|standard|1K|*": "220" }, invalid: new Set(), synced: effectiveA },
      effectiveB,
    );
    expect(withEditedNumber.working.images["model-a"]!.credits.standard!["1K"]!["*"]).toBe(220);
    expect(withEditedNumber.texts["img|model-a|standard|1K|*"]).toBe("220");

    // Даже если админ сейчас печатает невалидное значение (пустое поле), черновик не сбрасывается.
    const withInvalidText = syncElevenLabsDraft(
      {
        working: structuredClone(effectiveA),
        texts: { "img|model-a|standard|1K|*": "" },
        invalid: new Set(["img|model-a|standard|1K|*"]),
        synced: effectiveA,
      },
      effectiveB,
    );
    expect(withInvalidText.texts["img|model-a|standard|1K|*"]).toBe("");
    expect(withInvalidText.invalid.has("img|model-a|standard|1K|*")).toBe(true);
  });
});

describe("summarizeDraftChanges", () => {
  const defaults: ElevenLabsPriceTable = {
    version: "default",
    images: {
      "model-a": { credits: { low: { "1K": { "*": 100 } }, max: { "4K": { "*": 400 } } }, perReferenceCredits: 10 },
      "model-b": { credits: { standard: { "1K": { "*": 200 } } }, perReferenceCredits: 20 },
    },
    videos: {
      "vid-a": [{ resolution: "720p", sound: true, creditsPerSecond: 605 }],
    },
  };

  it("разделяет «свой тариф» (отличается от встроенного) и «не сохранено» (отличается от серверного)", () => {
    // На сервере model-a уже переопределена (150 вместо встроенных 100).
    const saved: ElevenLabsPricingResponse["effective"] = structuredClone(defaults);
    saved.images["model-a"]!.credits.low!["1K"]!["*"] = 150;

    // 1) Черновик равен серверному: model-a — «свой тариф», но не «не сохранено».
    const workingClean = structuredClone(saved);
    const cleanSummary = summarizeDraftChanges(cellsOf(workingClean), workingClean, saved, defaults, new Set());
    expect([...cleanSummary.customModels]).toEqual(["model-a"]);
    expect([...cleanSummary.unsavedModels]).toEqual([]);
    expect(cleanSummary.unsavedCellCount).toBe(0);

    // 2) Админ вернул model-a к встроенному значению (100), но ещё не сохранил:
    //    теперь это НЕ «свой тариф», но «не сохранено» относительно сервера!
    const workingReverted = structuredClone(saved);
    workingReverted.images["model-a"]!.credits.low!["1K"]!["*"] = 100;
    const revertedSummary = summarizeDraftChanges(cellsOf(workingReverted), workingReverted, saved, defaults, new Set());
    expect([...revertedSummary.customModels]).toEqual([]);
    expect([...revertedSummary.unsavedModels]).toEqual(["model-a"]);
    expect(revertedSummary.unsavedCellCount).toBe(1);

    // 3) Админ ввёл ошибку в model-b: попадает и в invalidModels, и в unsavedModels, и firstInvalidCell указывает на неё.
    const invalidKey = "img|model-b|standard|1K|*";
    const invalidSummary = summarizeDraftChanges(cellsOf(workingClean), workingClean, saved, defaults, new Set([invalidKey]));
    expect([...invalidSummary.customModels]).toEqual(["model-a"]);
    expect([...invalidSummary.unsavedModels]).toEqual(["model-b"]);
    expect([...invalidSummary.invalidModels]).toEqual(["model-b"]);
    expect(invalidSummary.unsavedCellCount).toBe(1);
    expect(invalidSummary.firstInvalidCell?.key).toBe(invalidKey);
  });

  it("переводит все уровни качества и находит человеческие имена моделей", () => {
    expect(QUALITY_LABELS).toEqual({
      standard: "стандарт",
      low: "Черновик",
      medium: "Обычное",
      high: "Высокое",
      max: "Максимум",
    });

    const map = getElModelMap();
    expect(map.get("gemini-3.1-flash-image")?.name).toBe("Nano Banana 2");
    expect(map.get("veo-3.1-fast-generate-001")?.name).toBe("Veo 3.1 Fast");
    expect(map.get("veo-3.1-fast-generate-001")?.videoModel?.id).toBe("veo-3.1-fast");

    const cells = cellsOf(defaults);
    expect(cells.find((c) => c.key === "img|model-a|low|1K|*")?.variant).toBe("Черновик · 1K");
    expect(cells.find((c) => c.key === "img|model-a|max|4K|*")?.variant).toBe("Максимум · 4K");
  });

  it("считает минимальную клиентскую цену модели без учёта доплаты за референс", () => {
    const cells = cellsOf(defaults).filter((c) => c.model === "model-a");
    // 100 EL credits * 0.1 * 1.5 = 15 (а не perReferenceCredits = 10 -> 2).
    expect(modelMinClientPrice(cells, defaults, 1.5)).toBe(15);
  });
});

describe("расчёт примера видеозаказа", () => {
  it("выбирает понятные длительности из values и range", () => {
    expect(videoSampleDurations({ values: [4, 6, 8] })).toEqual([4, 6, 8]);
    expect(videoSampleDurations({ min: 4, max: 30 })).toEqual([5, 8, 10]);
    expect(videoSampleDurations({ min: 3, max: 6 })).toEqual([3, 5, 6]);
  });

  it("считает видеозаказ честно через videoPriceOf без накопления ошибки округления за секунду", () => {
    const veoFast = videoCatalog.find((m) => m.id === "veo-3.1-fast")!;
    // 605 кредитов ElevenLabs/сек при наценке 1:
    // за 1 сек = ceil(60.5) = 61 кр., наивно 61 * 8 = 488 кр.;
    // честно через videoPriceOf: ceil(605 * 8 * 0.1) = ceil(484) = 484 кр.!
    const customRates = [{ resolution: "720p", sound: true, creditsPerSecond: 605 }];
    expect(calculateVideoOrderPrice(veoFast, customRates, 0, 8, 1)).toBe(484);
    expect(calculateVideoOrderPrice(veoFast, customRates, 0, 8, 1.5)).toBe(726);
  });
});
