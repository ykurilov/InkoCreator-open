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

describe("Кредиты ElevenLabs 1 к 1", () => {
  it("старые наценки не влияют на стоимость", () => {
    expect(STUDIO_CREDITS_PER_EL_CREDIT).toBe(1);
    for (const n of [0, 1, 10, 11, 204, 300, 410, 6000000]) {
      for (const multiplier of [0.01, 1, 1.5]) expect(studioCreditsOf(n, multiplier)).toBe(n);
    }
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

describe("priceOf: точные значения ElevenLabs", () => {
  it("GPT Image 2.5 и 2.6: качества, разрешения, референсы", () => {
    for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]) {
      expect(price({ model, quality: "low", resolution: "1K" })).toBe(54);
      expect(price({ model, quality: "medium", resolution: "1K" })).toBe(98);
      expect(price({ model, quality: "high", resolution: "1K" })).toBe(337);
      expect(price({ model, quality: "max", resolution: "1K" })).toBe(1295);
      expect(price({ model, quality: "low", resolution: "1K", referenceCount: 1 })).toBe(129);
    }

    for (const model of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"]) {
      expect(price({ model, quality: "low", resolution: "1K" })).toBe(168);
      expect(price({ model, quality: "medium", resolution: "1K" })).toBe(282);
      expect(price({ model, quality: "high", resolution: "1K" })).toBe(338);
      expect(price({ model, quality: "max", resolution: "4K" })).toBe(4274);
      expect(price({ model, quality: "low", resolution: "1K", referenceCount: 2 })).toBe(504);
    }
  });

  it("Nano Banana 3, 2.1, Pro и Seedream 5.5 / 5.0 Pro", () => {
    expect(price({ model: "nano-banana-3", resolution: "1K" })).toBe(204);
    expect(price({ model: "nano-banana-3", resolution: "2K" })).toBe(306);
    expect(price({ model: "nano-banana-3", resolution: "4K" })).toBe(688);
    expect(price({ model: "nano-banana-3", resolution: "1K", referenceCount: 1 })).toBe(408);
    expect(price({ model: "nano-banana-2.1", resolution: "2K" })).toBe(306);

    expect(price({ model: "nano-banana-pro", resolution: "1K" })).toBe(1218);
    expect(price({ model: "nano-banana-pro", resolution: "2K", aspect: "16:9" })).toBe(1218);
    expect(price({ model: "nano-banana-pro", resolution: "4K" })).toBe(1818);

    expect(price({ model: "seedream-5.5", resolution: "1K" })).toBe(122);
    expect(price({ model: "seedream-5.5", resolution: "2K" })).toBe(164);
    expect(price({ model: "seedream-5.5", resolution: "1K", referenceCount: 1 })).toBe(244);

    expect(price({ model: "seedream-5.0-pro", resolution: "1K" })).toBe(410);
    expect(price({ model: "seedream-5.0-pro", resolution: "2K" })).toBe(819);
  });

  it("Ideogram 4.6 (без качества, 1K/2K) и Ideogram 4.5 (low/medium/high)", () => {
    expect(price({ model: "ideogram-4.6", resolution: "1K" })).toBe(364);
    expect(price({ model: "ideogram-4.6", resolution: "2K" })).toBe(364);
    expect(validateParams({ modelId: "ideogram-4.6", resolution: "1K", aspect: "1:1", count: 1, referenceCount: 0, background: "transparent" })).toEqual([]);
    expect(price({ model: "ideogram-4.5", quality: "low", resolution: "1K" })).toBe(182);
    expect(price({ model: "ideogram-4.5", quality: "medium", resolution: "1K" })).toBe(364);
    expect(price({ model: "ideogram-4.5", quality: "high", resolution: "2K" })).toBe(1334);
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

  it("старый множитель игнорируется, поддерживаются правки админа через withElevenLabsOverrides", () => {
    expect(price({ model: "nano-banana-pro", resolution: "1K" }, 1.5)).toBe(1218);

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
    expect(price({ model: "nano-banana-pro", resolution: "1K" }, 1, customTable)).toBe(500);
    expect(price({ model: "nano-banana-pro", resolution: "1K", referenceCount: 2 }, 1, customTable)).toBe(700);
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
