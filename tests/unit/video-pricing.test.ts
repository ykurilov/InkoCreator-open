import { describe, expect, it } from "vitest";
import { ELEVENLABS_PRICES, withElevenLabsOverrides } from "@shared/elevenlabs-prices";
import { VIDEO_EL_MODELS, videoCatalog, videoCatalogFor, videoModelById } from "@shared/video-models";
import { videoPriceOf, videoPriceVersion } from "@shared/video-pricing";
import type { VideoModel } from "@shared/video-types";

const model = (id: string) => videoModelById(id)!;
const price = (id: string, input: { resolution: string; duration: number; sound?: boolean; count?: number }, markup = 1) =>
  videoPriceOf(model(id), { count: 1, ...input }, markup);

describe("videoCatalog: 31 видеомодель ElevenLabs MCP", () => {
  it("ровно 31 модель и у каждой есть ставки в ELEVENLABS_PRICES", () => {
    expect(videoCatalog).toHaveLength(31);
    expect(Object.keys(VIDEO_EL_MODELS)).toHaveLength(31);
    expect(Object.keys(ELEVENLABS_PRICES.videos)).toHaveLength(31);

    for (const candidate of videoCatalog) {
      expect(ELEVENLABS_PRICES.videos[VIDEO_EL_MODELS[candidate.id]!], candidate.id).toBeDefined();
      expect(candidate.resolutions.length, candidate.id).toBeGreaterThan(0);
      expect(candidate.rates.length, candidate.id).toBeGreaterThan(0);
      for (const resolution of candidate.resolutions) {
        const quoted = videoPriceOf(candidate, { resolution: resolution.id, duration: 5, count: 1 }, 1);
        expect(Number.isInteger(quoted.perVariant), `${candidate.id} ${resolution.id}`).toBe(true);
        expect(quoted.perVariant, `${candidate.id} ${resolution.id}`).toBeGreaterThan(0);
      }
    }
  });
});

describe("videoPriceOf: creditsPerSecond × duration", () => {
  it("Veo 3.1 Fast: 1080p 8 с со звуком (909 EL/с) и без звука (606 EL/с)", () => {
    expect(price("veo-3.1-fast", { resolution: "1080p", duration: 8, sound: true }).perVariant).toBe(7272);
    expect(price("veo-3.1-fast", { resolution: "1080p", duration: 8, sound: false }).perVariant).toBe(4848);
    expect(price("veo-3.1-fast", { resolution: "4K", duration: 4, sound: true }).perVariant).toBe(8484);
  });

  it("Kling 3.0 Pro: 1080p со звуком дороже, чем без; 4K без разницы по звуку", () => {
    const withSound = price("kling-3.0-pro", { resolution: "1080p", duration: 5, sound: true }).perVariant;
    const without = price("kling-3.0-pro", { resolution: "1080p", duration: 5, sound: false }).perVariant;
    expect(withSound).toBe(5095);
    expect(without).toBe(3395);
    expect(withSound).toBeGreaterThan(without);
    expect(price("kling-3.0-pro", { resolution: "4K", duration: 5, sound: true }).perVariant).toBe(12730);
    expect(price("kling-3.0-pro", { resolution: "4K", duration: 5, sound: false }).perVariant).toBe(12730);
  });

  it("Seedance 2.5 и HappyWan: прямое умножение без доплат и площади кадра", () => {
    expect(price("seedance-2.5", { resolution: "1080p", duration: 10 }).perVariant).toBe(62660);
    expect(price("seedance-2.5", { resolution: "720p", duration: 5 }).perVariant).toBe(14005);
    expect(price("happywan", { resolution: "480p", duration: 5 }).perVariant).toBe(1515);
    expect(price("happywan", { resolution: "1080p", duration: 6 }).perVariant).toBe(7272);
  });

  it("Kling 4.0: звук всегда, флаг sound цену не меняет", () => {
    expect(price("kling-4.0", { resolution: "720p", duration: 5, sound: true }).perVariant).toBe(4760);
    expect(price("kling-4.0", { resolution: "720p", duration: 5 }).perVariant).toBe(4760);
  });

  it("наценка не применяется, итог = perVariant × count", () => {
    expect(price("kling-4.0", { resolution: "720p", duration: 5 }, 1.5).perVariant).toBe(4760);
    expect(price("kling-3.0-pro", { resolution: "1080p", duration: 5, sound: false }, 1.5).perVariant).toBe(3395);

    const multi = price("kling-4.0", { resolution: "720p", duration: 5, count: 3 });
    expect(multi.perVariant).toBe(4760);
    expect(multi.total).toBe(14280);
  });

  it("videoCatalogFor подхватывает переопределения из withElevenLabsOverrides", () => {
    const overridden = withElevenLabsOverrides(ELEVENLABS_PRICES, {
      videos: {
        "kling-4": [
          { resolution: "720p", sound: null, creditsPerSecond: 1000 },
          { resolution: "1080p", sound: null, creditsPerSecond: 2000 },
        ],
      },
    });
    const customCatalog = videoCatalogFor(overridden);
    const kling = customCatalog.find((m) => m.id === "kling-4.0")!;
    expect(videoPriceOf(kling, { resolution: "720p", duration: 5, count: 1 }, 1)).toEqual({ perVariant: 5000, total: 5000 });
    expect(videoPriceVersion(1, customCatalog)).not.toBe(videoPriceVersion(1, videoCatalog));
  });

  it("нет такой ставки — понятная ошибка; крошечная ставка даёт минимум 1 кредит", () => {
    expect(() => price("kling-4.0", { resolution: "4K", duration: 5 })).toThrow(/Нет ставки/);

    const tinyModel: VideoModel = {
      ...model("kling-4.0"),
      rates: model("kling-4.0").rates.map((r) => ({ ...r, creditsPerSecond: 1 })),
    };
    expect(videoPriceOf(tinyModel, { resolution: "720p", duration: 1, count: 1 }, 0.01)).toEqual({ perVariant: 1, total: 1 });
  });
});

describe("videoPriceVersion", () => {
  it("начинается с video- и стабильна при тех же ставках", () => {
    expect(videoPriceVersion(1, videoCatalog)).toMatch(/^video-[0-9a-f]{8,}$/);
    expect(videoPriceVersion(1, videoCatalog)).toBe(videoPriceVersion(1, videoCatalog));
  });

  it("меняется при смене наценки", () => {
    expect(videoPriceVersion(1.5, videoCatalog)).not.toBe(videoPriceVersion(1, videoCatalog));
  });

  it("меняется при смене любой ставки любой модели", () => {
    const base = videoPriceVersion(1, videoCatalog);
    for (const target of videoCatalog) {
      const changed: VideoModel[] = videoCatalog.map((candidate) =>
        candidate.id !== target.id
          ? candidate
          : { ...candidate, rates: candidate.rates.map((rate, i) => (i === 0 ? { ...rate, creditsPerSecond: rate.creditsPerSecond + 1 } : rate)) },
      );
      expect(videoPriceVersion(1, changed)).not.toBe(base);
    }
  });
});
