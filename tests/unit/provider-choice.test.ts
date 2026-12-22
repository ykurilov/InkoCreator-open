import { describe, expect, it } from "vitest";
import { providerCatalog, videoModelFor } from "@server/generation/provider-catalog";
import { imageRoute, routeForLaunch, videoRoute, type ProviderAccess } from "@server/generation/provider-choice";
import { validateParams } from "@shared/catalog";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import { priceOf, studioCreditsOf } from "@shared/pricing";
import { videoPriceOf } from "@shared/video-pricing";
import { videoPricing } from "@shared/video-models";
import { planVideo } from "@shared/video-plan";

// Кому уходит генерация в режиме ElevenLabs MCP-only и что студия при этом показывает.

const EL: ProviderAccess = { elevenlabs: { prices: ELEVENLABS_PRICES } };
const NONE: ProviderAccess = {};
const FAKE: ProviderAccess = { fake: true };

describe("imageRoute: модель картинок", () => {
  it("все модели каталога идут через ElevenLabs при подключённом MCP или в fake-режиме", () => {
    expect(imageRoute(EL, { modelId: "gpt-image-2.5-flare" })).toBe("elevenlabs");
    expect(imageRoute(EL, { modelId: "nano-banana-pro" })).toBe("elevenlabs");
    expect(imageRoute(EL, { modelId: "gpt-image-2" })).toBe("elevenlabs");
    expect(imageRoute(EL, { modelId: "seedream-5.0-pro" })).toBe("elevenlabs");
    expect(imageRoute(FAKE, { modelId: "gpt-image-2.5-flare" })).toBe("elevenlabs");
    expect(imageRoute(NONE, { modelId: "gpt-image-2.5-flare" })).toBeNull();
  });

  it("неизвестная модель — никак", () => {
    expect(imageRoute(EL, { modelId: "nope" })).toBeNull();
  });
});

describe("videoRoute: модель видео", () => {
  it("все 31 видеомодели идут через ElevenLabs при подключённом MCP", () => {
    expect(videoRoute(EL, "veo-3.1-fast")).toBe("elevenlabs");
    expect(videoRoute(EL, "veo-3.1")).toBe("elevenlabs");
    expect(videoRoute(EL, "kling-4.0")).toBe("elevenlabs");
    expect(videoRoute(EL, "seedance-2.5")).toBe("elevenlabs");
    expect(videoRoute(NONE, "veo-3.1-fast")).toBeNull();
    expect(videoRoute(EL, "nope")).toBeNull();
  });
});

describe("routeForLaunch", () => {
  it("картинка и видео маршрутизируются в elevenlabs", () => {
    expect(routeForLaunch(EL, { kind: "image", modelId: "gpt-image-2.5-flare" })).toBe("elevenlabs");
    expect(routeForLaunch(EL, { kind: "video", modelId: "veo-3.1-fast" })).toBe("elevenlabs");
    expect(routeForLaunch(FAKE, { kind: "image", modelId: "gpt-image-2.5-flare" })).toBe("elevenlabs");
    expect(routeForLaunch(NONE, { kind: "video", modelId: "veo-3.1-fast" })).toBeNull();
  });
});

describe("providerCatalog: что видит студия", () => {
  it("без подключённого провайдера каталог пустой", () => {
    const empty = providerCatalog(NONE);
    expect(empty.models).toEqual([]);
    expect(empty.video).toEqual([]);
  });

  it("MCP открывает все 31 модель картинок и все 31 модель видео с ценами EL × 0,1", () => {
    const catalog = providerCatalog(EL);
    expect(catalog.models).toHaveLength(31);
    expect(catalog.video).toHaveLength(31);

    const pro = catalog.models.find((model) => model.id === "nano-banana-pro")!;
    expect(pro.maxReferences).toBe(10);
    const sunburst = catalog.models.find((model) => model.id === "gpt-image-2.6-sunburst")!;
    expect(sunburst.maxReferences).toBe(10);
    expect(sunburst.transparency).toBe(true);

    // Цена модели через ElevenLabs = studioCreditsOf(elCredits, markup)
    const input = { model: "gpt-image-2.5-flare", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 };
    expect(priceOf(input, 1, catalog.priceTable)).toBe(studioCreditsOf(54, 1));
    expect(priceOf(input, 2, catalog.priceTable)).toBe(studioCreditsOf(54, 2));

    expect(priceOf({ model: "seedream-5.5", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(122, 1));
    expect(priceOf({ model: "seedream-5.5", resolution: "2K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(164, 1));
    expect(priceOf({ model: "seedream-5.5", resolution: "1K", aspect: "1:1", referenceCount: 1 }, 1, catalog.priceTable)).toBe(studioCreditsOf(122 + 122, 1));

    expect(priceOf({ model: "seedream-5.0-pro", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(410, 1));
    expect(priceOf({ model: "seedream-5.0-pro", resolution: "2K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(819, 1));

    expect(priceOf({ model: "nano-banana-3", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(204, 1));
    expect(priceOf({ model: "nano-banana-3", resolution: "2K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(306, 1));
    expect(priceOf({ model: "nano-banana-3", resolution: "4K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(688, 1));

    const ideogram = catalog.models.find((m) => m.id === "ideogram-4.6")!;
    expect(ideogram.qualities).toEqual([]);
    expect(ideogram.resolutions).toEqual(["1K", "2K"]);
    expect(ideogram.transparency).toBe(true);
    expect(ideogram.aspects).not.toContain("21:9");
    expect(priceOf({ model: "ideogram-4.6", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(364, 1));
    expect(priceOf({ model: "ideogram-4.6", resolution: "2K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(364, 1));

    const ideogram45 = catalog.models.find((m) => m.id === "ideogram-4.5")!;
    expect(ideogram45.qualities.map((q) => q.id)).toEqual(["low", "medium", "high"]);
    expect(priceOf({ model: "ideogram-4.5", quality: "low", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(182, 1));
    expect(priceOf({ model: "ideogram-4.5", quality: "medium", resolution: "1K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(364, 1));
    expect(priceOf({ model: "ideogram-4.5", quality: "high", resolution: "2K", aspect: "1:1", referenceCount: 0 }, 1, catalog.priceTable)).toBe(studioCreditsOf(1334, 1));

    const recraftVec = catalog.models.find((m) => m.id === "recraft-v4.1-pro-vector")!;
    expect(recraftVec.aspects).not.toContain("16:9");
    expect(recraftVec.aspects).not.toContain("9:16");
    expect(recraftVec.auto).toBeNull();

    const wan26 = catalog.video.find((m) => m.id === "wan-2.6")!;
    expect(wan26.resolutions.map((r) => r.id)).toEqual(["720p", "1080p"]);

    // Все 31 картиночные модели валидируются и считаются по цене во всех своих сочетаниях
    for (const model of catalog.models) {
      const qualities = model.qualities.length > 0 ? model.qualities.map((q) => q.id) : [undefined];
      for (const quality of qualities) {
        for (const resolution of model.resolutions) {
          for (const aspect of model.aspects) {
            expect(validateParams({ modelId: model.id, quality, resolution, aspect, count: 1, referenceCount: 0 }, catalog.models), `${model.id} ${quality} ${resolution} ${aspect}`).toEqual([]);
            const cost = priceOf({ model: model.id, quality, resolution, aspect, referenceCount: 0 }, 1, catalog.priceTable);
            expect(cost, `${model.id} ${quality} ${resolution} ${aspect}`).toBeGreaterThan(0);
          }
        }
      }
    }

    // Все 31 видеомодели планируются и считаются по цене во всех своих разрешениях и вариантах звука
    const vp = videoPricing(1);
    for (const model of catalog.video) {
      expect(model.resolutions.length, model.id).toBeGreaterThan(0);
      const sounds = model.sound.kind === "toggle" ? [false, true] : [undefined];
      for (const resolution of model.resolutions) {
        expect(resolution.sizes.length, `${model.id} ${resolution.id}`).toBeGreaterThan(0);
        for (const sound of sounds) {
          const plan = planVideo(model, { frames: {}, references: [], resolution: resolution.id, aspect: resolution.sizes[0]!.aspect, ...(sound !== undefined ? { sound } : {}), count: 1 }, vp);
          expect(plan.price.total, `${model.id} ${resolution.id} sound=${sound}`).toBeGreaterThan(0);
          expect(plan.canLaunch, `${model.id} ${resolution.id}`).toBe(true);
        }
      }
    }
  });

  it("Veo через ElevenLabs: с референсами только 8 с — форма сама ставит 8", () => {
    for (const id of ["veo-3.1", "veo-3.1-fast"]) {
      const veo = providerCatalog(EL).video.find((model) => model.id === id)!;
      expect(veo.durationRules).toEqual([{ whenInputs: ["references"], values: [8] }]);
      const plan = planVideo(veo, { frames: {}, references: [{ id: "r1", width: 1024, height: 1024 }], count: 1, duration: 4 }, videoPricing(1));
      expect(plan.chosen.duration).toBe(8);
      expect(plan.options.durations).toEqual([8]);
    }
  });

  it("Kling 4.0 / O3 Pro / Omni Video в MCP сбрасывают videos.withFrames и не падают в planVideo при первом кадре + видео-референсе", () => {
    const mcpCatalog = providerCatalog(EL);
    const vp = videoPricing(1);
    for (const id of ["kling-4.0", "kling-o3-pro", "kling-omni-video"]) {
      const model = mcpCatalog.video.find((m) => m.id === id)!;
      expect(model.limits.videos?.withFrames, id).toBe(false);
      const plan = planVideo(
        model,
        {
          frames: { first: { id: "f1", width: 1280, height: 720 } },
          references: [{ id: "v1", width: 1280, height: 720, kind: "video", durationMs: 5_000, bytes: 1_000_000 }],
          duration: 5,
          resolution: "1080p",
          aspect: "16:9",
          count: 1,
        },
        vp,
      );
      expect(plan.send.first).toBe("f1");
      expect(plan.send.references).toEqual([]);
      expect(plan.dropped).toContainEqual({ what: "reference", id: "v1", reason: "frames_without_references" });
    }
  });

  it("Wan 2.6 в MCP поддерживает аудио-референсы (аудиорежимы и limits.audios)", () => {
    const wan26 = providerCatalog(EL).video.find((m) => m.id === "wan-2.6")!;
    expect(wan26.limits.audios).not.toBeNull();
    expect(wan26.modes.some((m) => m.audios)).toBe(true);
    const plan = planVideo(
      wan26,
      {
        frames: {},
        references: [{ id: "a1", width: 0, height: 0, kind: "audio", durationMs: 5_000, bytes: 100_000 }],
        duration: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
      },
      videoPricing(1),
    );
    expect(plan.send.references).toEqual(["a1"]);
    expect(plan.dropped).toEqual([]);
    expect(plan.mode.audios).toBe(true);
  });

  it("videoModelFor учитывает актуальную таблицу цен ElevenLabs и мемоизацию каталога", () => {
    expect(providerCatalog(EL)).toBe(providerCatalog({ elevenlabs: { prices: ELEVENLABS_PRICES } }));
    const customPrices = {
      ...ELEVENLABS_PRICES,
      version: "custom-v1",
      videos: {
        ...ELEVENLABS_PRICES.videos,
        "bytedance-seedance-v2-fast": [{ resolution: "720p", sound: null, creditsPerSecond: 999 }],
      },
    };
    const model = videoModelFor({ elevenlabs: { prices: customPrices } }, "seedance-2.0-fast")!;
    expect(model.resolutions.map((r) => r.id)).toEqual(["720p"]);
    expect(videoPriceOf(model, { resolution: "720p", duration: 4, count: 1 }, 1).perVariant).toBe(studioCreditsOf(999 * 4, 1));
  });
});
