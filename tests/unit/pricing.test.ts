import { describe, expect, it } from "vitest";
import { IMAGE_EL_MODELS, MODELS, imagePriceTable, publicCatalog, qualityResolutionIssue, validateParams } from "@shared/catalog";
import {
  ELEVENLABS_PRICES,
  STUDIO_CREDITS_PER_EL_CREDIT,
  priceOf,
  studioCreditsOf,
  withElevenLabsOverrides,
  type PriceInput,
  type PriceTable,
} from "@shared/pricing";

const TABLE = imagePriceTable(ELEVENLABS_PRICES);
const price = (input: Partial<PriceInput> & { model: string; resolution: string }, markup = 1, table: PriceTable = TABLE) =>
  priceOf({ aspect: "1:1", referenceCount: 0, ...input }, markup, table);

describe("studioCreditsOf: кредиты ElevenLabs × 0,1 × наценка", () => {
  it("округляет вверх до целого кредита студии, без ошибок двоичной арифметики", () => {
    expect(STUDIO_CREDITS_PER_EL_CREDIT).toBe(0.1);
    expect(studioCreditsOf(0, 1)).toBe(0);
    expect(studioCreditsOf(1, 1)).toBe(1);
    expect(studioCreditsOf(10, 1)).toBe(1);
    expect(studioCreditsOf(11, 1)).toBe(2);
    // 204 × 0,1 = 20,4 → 21; 300 × 0,1 = 30,000000000000004 → 30 (не 31)
    expect(studioCreditsOf(204, 1)).toBe(21);
    expect(studioCreditsOf(300, 1)).toBe(30);
    expect(studioCreditsOf(410, 1)).toBe(41);
    // Наценка применяется до округления: 204 × 0,1 × 1,5 = 30,6 → 31; 100 × 0,1 × 1,5 = 15
    expect(studioCreditsOf(204, 1.5)).toBe(31);
    expect(studioCreditsOf(100, 1.5)).toBe(15);
    // Крошечная положительная цена не превращается в 0
    expect(studioCreditsOf(1, 0.01)).toBe(1);
  });
});

describe("MODELS и ELEVENLABS_PRICES: 31 картиночная модель MCP", () => {
  it("ровно 31 модель, у каждой есть цена в ELEVENLABS_PRICES, прозрачность только у 7 моделей", () => {
    expect(MODELS).toHaveLength(31);
    expect(Object.keys(IMAGE_EL_MODELS)).toHaveLength(31);
    expect(Object.keys(ELEVENLABS_PRICES.images)).toHaveLength(31);

    const transparentIds = MODELS.filter((m) => m.transparency).map((m) => m.id).sort();
    expect(transparentIds).toEqual([
      "gpt-image-2.5-flare",
      "gpt-image-2.5-sunburst",
      "gpt-image-2.6-flare",
      "gpt-image-2.6-sunburst",
      "ideogram-4.6",
      "nano-banana-3",
      "seedream-5.5",
    ]);

    for (const model of MODELS) {
      expect(ELEVENLABS_PRICES.images[IMAGE_EL_MODELS[model.id]], model.id).toBeDefined();
    }
  });

  it("каждая допустимая комбинация (модель, качество, разрешение, пропорция) даёт целое положительное число кредитов", () => {
    for (const model of MODELS) {
      for (const resolution of model.resolutions) {
        for (const aspect of model.aspects) {
          for (const quality of model.qualities.length ? model.qualities.map((q) => q.id) : [undefined]) {
            if (qualityResolutionIssue(model, quality, resolution)) continue;
            const value = priceOf({ model: model.id, quality, resolution, aspect, referenceCount: 0 }, 1, TABLE);
            expect(Number.isInteger(value), `${model.id} ${quality} ${resolution} ${aspect}`).toBe(true);
            expect(value, `${model.id} ${quality} ${resolution} ${aspect}`).toBeGreaterThan(0);
          }
        }
      }
    }
  });
});

describe("priceOf: точные значения EL × 0,1", () => {
  it("GPT Image 2.5 и 2.6: качества, разрешения, референсы", () => {
    // 2.5: low 1K = 54 EL → 6, medium 1K = 98 → 10, high 1K = 337 → 34, max 1K = 1295 → 130, ref = +75 EL
    for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]) {
      expect(price({ model, quality: "low", resolution: "1K" })).toBe(6);
      expect(price({ model, quality: "medium", resolution: "1K" })).toBe(10);
      expect(price({ model, quality: "high", resolution: "1K" })).toBe(34);
      expect(price({ model, quality: "max", resolution: "1K" })).toBe(130);
      // 54 + 75 = 129 EL → 13
      expect(price({ model, quality: "low", resolution: "1K", referenceCount: 1 })).toBe(13);
    }

    // 2.6: low 1K = 168 → 17, medium 1K = 282 → 29, high 1K = 338 → 34, max 4K = 4274 → 428, ref = +168 EL
    for (const model of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]) {
      expect(price({ model, quality: "low", resolution: "1K" })).toBe(17);
      expect(price({ model, quality: "medium", resolution: "1K" })).toBe(29);
      expect(price({ model, quality: "high", resolution: "1K" })).toBe(34);
      expect(price({ model, quality: "max", resolution: "4K" })).toBe(428);
      // 168 + 2 × 168 = 504 EL → 51
      expect(price({ model, quality: "low", resolution: "1K", referenceCount: 2 })).toBe(51);
    }
  });

  it("Nano Banana 3, 2.1, Pro и Seedream 5.5 / 5.0 Pro", () => {
    // Nano Banana 3 & 2.1: 1K = 204 → 21, 2K = 306 → 31, 4K = 688 → 69, ref = +204 EL
    expect(price({ model: "nano-banana-3", resolution: "1K" })).toBe(21);
    expect(price({ model: "nano-banana-3", resolution: "2K" })).toBe(31);
    expect(price({ model: "nano-banana-3", resolution: "4K" })).toBe(69);
    // 204 + 204 = 408 → 41
    expect(price({ model: "nano-banana-3", resolution: "1K", referenceCount: 1 })).toBe(41);
    expect(price({ model: "nano-banana-2.1", resolution: "2K" })).toBe(31);

    // Nano Banana Pro: 1K = 1218 → 122, 2K = 1218 → 122, 4K = 1818 → 182
    expect(price({ model: "nano-banana-pro", resolution: "1K" })).toBe(122);
    expect(price({ model: "nano-banana-pro", resolution: "2K", aspect: "16:9" })).toBe(122);
    expect(price({ model: "nano-banana-pro", resolution: "4K" })).toBe(182);

    // Seedream 5.5: 1K = 122 → 13, 2K = 164 → 17, ref = +122 EL
    expect(price({ model: "seedream-5.5", resolution: "1K" })).toBe(13);
    expect(price({ model: "seedream-5.5", resolution: "2K" })).toBe(17);
    expect(price({ model: "seedream-5.5", resolution: "1K", referenceCount: 1 })).toBe(25);

    // Seedream 5.0 Pro: 1K = 410 → 41, 2K = 819 → 82
    expect(price({ model: "seedream-5.0-pro", resolution: "1K" })).toBe(41);
    expect(price({ model: "seedream-5.0-pro", resolution: "2K" })).toBe(82);
  });

  it("Ideogram 4.6 (без качества, 1K/2K) и Ideogram 4.5 (low/medium/high)", () => {
    expect(price({ model: "ideogram-4.6", resolution: "1K" })).toBe(37);
    expect(price({ model: "ideogram-4.6", resolution: "2K" })).toBe(37);
    expect(validateParams({ modelId: "ideogram-4.6", resolution: "1K", aspect: "1:1", count: 1, referenceCount: 0, background: "transparent" })).toEqual([]);
    expect(price({ model: "ideogram-4.5", quality: "low", resolution: "1K" })).toBe(19);
    expect(price({ model: "ideogram-4.5", quality: "medium", resolution: "1K" })).toBe(37);
    expect(price({ model: "ideogram-4.5", quality: "high", resolution: "2K" })).toBe(134);
  });

  it("«Авто» берёт максимум по строке разрешения (без множителя)", () => {
    for (const model of MODELS.filter((m) => m.auto)) {
      for (const resolution of model.auto!.withReferences) {
        for (const quality of model.qualities.length ? model.qualities.map((q) => q.id) : [undefined]) {
          const autoPrice = price({ model: model.id, quality, resolution, aspect: "auto" });
          const maxAspect = Math.max(...model.aspects.map((aspect) => price({ model: model.id, quality, resolution, aspect })));
          expect(autoPrice, `${model.id} ${quality} ${resolution}`).toBe(maxAspect);
        }
      }
    }
  });

  it("наценка применяется до округления и поддерживаются правки админа через withElevenLabsOverrides", () => {
    // 1218 EL × 0,1 × 1,5 = 182,7 → 183
    expect(price({ model: "nano-banana-pro", resolution: "1K" }, 1.5)).toBe(183);

    const overridden = withElevenLabsOverrides(ELEVENLABS_PRICES, {
      images: {
        "gemini-3-pro-image": {
          credits: { standard: { "1K": { "*": 500 }, "2K": { "*": 500 }, "4K": { "*": 1000 } } },
          perReferenceCredits: 100,
        },
      },
    });
    const customTable = imagePriceTable(overridden);
    expect(customTable.version).not.toBe(TABLE.version);
    expect(price({ model: "nano-banana-pro", resolution: "1K" }, 1, customTable)).toBe(50);
    expect(price({ model: "nano-banana-pro", resolution: "1K", referenceCount: 2 }, 1, customTable)).toBe(70);
  });

  it("таблица после JSON-сериализации и publicCatalog работают одинаково, а отсутствующая клетка бросает ошибку", () => {
    const pub = publicCatalog(1.25);
    expect(pub.models).toHaveLength(31);
    expect(pub.priceVersion).toBe(ELEVENLABS_PRICES.version);
    const fromJson = JSON.parse(JSON.stringify(pub.priceTable)) as PriceTable;
    expect(price({ model: "gpt-image-2.5-flare", quality: "medium", resolution: "2K", aspect: "9:16", referenceCount: 3 }, 1.25, fromJson))
      .toBe(price({ model: "gpt-image-2.5-flare", quality: "medium", resolution: "2K", aspect: "9:16", referenceCount: 3 }, 1.25, TABLE));

    expect(() => price({ model: "no-such-model", resolution: "1K" })).toThrow(/Нет цены для модели/);
    expect(() => price({ model: "seedream-5.5", resolution: "4K" })).toThrow(/Нет цены:/);
    expect(() => price({ model: "seedream-5.5", resolution: "1K", aspect: "21:9" })).toThrow(/Нет цены:/);
  });
});
