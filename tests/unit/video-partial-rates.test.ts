import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@ykurilov/ds-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { publicCatalog } from "@shared/catalog";
import { REFERENCE_LIMITS } from "@shared/limits";
import { videoCatalog, videoModelById } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import type { PublicVideoCatalog, VideoModel } from "@shared/video-types";
import type { Bootstrap } from "@/lib/bootstrap";
import { guardCatalog } from "@/lib/catalog-guard";
import type { StudioCatalog } from "@/features/prompt-bar/store";
import { DEFAULT_VIDEO_DRAFT, fitVideoSettings, tryPlanVideo, tryVideoPlanOf, videoPlanOf } from "@/features/prompt-bar/video-draft";
import { videoParamGroups } from "@/features/prompt-bar/video-options";

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

const pricing = { markup: 1, version: "test" };

function toggleModel(): VideoModel {
  const model = videoModelById("veo-3.1-fast")!;
  expect(model.sound.kind).toBe("toggle");
  expect(model.resolutions.length).toBeGreaterThanOrEqual(2);
  return structuredClone(model);
}

function makeStudio(videoModels: VideoModel[]): StudioCatalog & { video: PublicVideoCatalog } {
  const base = publicCatalog(1);
  return {
    ...base,
    video: { priceVersion: videoPriceVersion(1, videoModels), models: videoModels },
  };
}

function stubBrowser(saved = new Map<string, string>()) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

function makeBootstrap(catalog: Bootstrap["catalog"]): Bootstrap {
  return {
    user: { id: "00000000-0000-4000-8000-000000000001", email: "user@example.com", name: "Тест", role: "user", mcpEnabled: false },
    balance: 1000,
    expiring: { amount: 0, expiresAt: null },
    catalog,
    feed: { items: [], nextCursor: null },
    limits: REFERENCE_LIMITS,
    modelSets: {
      image: { models: [], orderMode: "usage", removed: [] },
      video: { models: [], orderMode: "usage", removed: [] },
      usage: { image: {}, video: {} },
      novelties: [],
    },
  };
}

async function renderPromptBarWith(catalog: Bootstrap["catalog"], draft: unknown, mode?: "image" | "video"): Promise<string> {
  vi.resetModules();
  const saved = new Map<string, string>();
  if (draft !== undefined) saved.set("yk-prompt-draft:00000000-0000-4000-8000-000000000001", JSON.stringify(draft));
  stubBrowser(saved);
  const { primeCache } = await import("@/lib/bootstrap");
  const { promptBar } = await import("@/features/prompt-bar/store");
  const { PromptBar } = await import("@/features/prompt-bar/PromptBar");

  const bootstrap = makeBootstrap(catalog);
  promptBar.setUser(bootstrap.user.id);
  promptBar.setCatalog(bootstrap.catalog);
  if (mode) promptBar.setMode(mode);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  primeCache(client, bootstrap);

  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        ToastProvider,
        null,
        createElement(Router, { ssrPath: "/", children: createElement(PromptBar) }),
      ),
    ),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("защита клиентской студии от неполных видеоставок (Audit11 F2)", () => {
  describe("guardCatalog", () => {
    it("исключает модель с пустыми ставками и с пустым resolutions, а при 0 рабочих моделей возвращает пустой video.models", () => {
      const noRates: VideoModel = { ...toggleModel(), id: "broken-no-rates", rates: [] };
      const noRes: VideoModel = { ...toggleModel(), id: "broken-no-res", resolutions: [] };
      const allBroken = makeStudio([noRates, noRes]);

      const guarded = guardCatalog(allBroken);
      expect(guarded.video).toBeDefined();
      expect(guarded.video!.models).toEqual([]);
      expect(guarded.video).not.toBe(allBroken.video);
    });

    it("сохраняет модель, если ставка есть не для дефолтной комбинации, а для другого звука или второго разрешения", () => {
      const base = toggleModel();
      const nonDefaultSound = !(base.sound as { default: boolean }).default;
      const altSoundOnly: VideoModel = {
        ...base,
        id: "alt-sound-only",
        rates: base.rates.filter((r) => r.sound === nonDefaultSound),
      };
      const secondRes = base.resolutions[1]!.id;
      const secondResOnly: VideoModel = {
        ...base,
        id: "second-res-only",
        rates: base.rates.filter((r) => r.resolution === secondRes),
      };
      const emptyRates: VideoModel = { ...base, id: "empty-rates", rates: [] };

      const guarded = guardCatalog(makeStudio([altSoundOnly, secondResOnly, emptyRates]));
      expect(guarded.video!.models.map((m) => m.id)).toEqual(["alt-sound-only", "second-res-only"]);
    });
  });

  describe("tryPlanVideo / fitVideoSettings / videoPlanOf", () => {
    it("подбирает sound: true при черновике с sound: false и ставкой только для sound: true", () => {
      const base = toggleModel();
      const soundTrueOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.sound === true) };
      const draftSettings = { ...DEFAULT_VIDEO_DRAFT, modelId: soundTrueOnly.id, sound: false };

      const fitted = fitVideoSettings(draftSettings, soundTrueOnly, pricing);
      expect(fitted).not.toBeNull();
      expect(fitted!.sound).toBe(true);

      const studio = makeStudio([soundTrueOnly]);
      const plan = videoPlanOf({ ...draftSettings, references: [], frames: {} }, studio);
      expect(plan.chosen.sound).toBe("on");
      expect(plan.price.total).toBeGreaterThan(0);
    });

    it("подбирает sound: false при черновике с sound: true и ставкой только для sound: false", () => {
      const base = toggleModel();
      const soundFalseOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.sound === false) };
      const draftSettings = { ...DEFAULT_VIDEO_DRAFT, modelId: soundFalseOnly.id, sound: true };

      const fitted = fitVideoSettings(draftSettings, soundFalseOnly, pricing);
      expect(fitted).not.toBeNull();
      expect(fitted!.sound).toBe(false);

      const studio = makeStudio([soundFalseOnly]);
      const plan = videoPlanOf({ ...draftSettings, references: [], frames: {} }, studio);
      expect(plan.chosen.sound).toBe("off");
    });

    it("подбирает единственное доступное разрешение, если у выбранного нет ставки", () => {
      const base = toggleModel();
      const firstRes = base.resolutions[0]!.id;
      const secondRes = base.resolutions[1]!.id;
      const secondResOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.resolution === secondRes) };
      const draftSettings = { ...DEFAULT_VIDEO_DRAFT, modelId: secondResOnly.id, resolution: firstRes };

      const fitted = fitVideoSettings(draftSettings, secondResOnly, pricing);
      expect(fitted).not.toBeNull();
      expect(fitted!.resolution).toBe(secondRes);
    });

    it("возвращает null без исключений при пустых ставках или пустых разрешениях", () => {
      const base = toggleModel();
      const noRates: VideoModel = { ...base, rates: [] };
      const noRes: VideoModel = { ...base, resolutions: [] };

      expect(tryPlanVideo(noRates, { frames: {}, references: [], count: 1 }, pricing)).toBeNull();
      expect(tryPlanVideo(noRes, { frames: {}, references: [], count: 1 }, pricing)).toBeNull();
      expect(fitVideoSettings(DEFAULT_VIDEO_DRAFT, noRates, pricing)).toBeNull();
      expect(fitVideoSettings(DEFAULT_VIDEO_DRAFT, noRes, pricing)).toBeNull();
      expect(tryVideoPlanOf(DEFAULT_VIDEO_DRAFT, makeStudio([noRates]))).toBeNull();
    });
  });

  describe("store: fitToCatalog / fitVideo / setVideoSettings", () => {
    it("setCatalog на вкладке картинок не падает и чинит черновик с sound: false при ставке только sound: true", async () => {
      vi.resetModules();
      const base = toggleModel();
      const soundTrueOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.sound === true) };
      stubBrowser(new Map([["yk-prompt-draft:u1", JSON.stringify({
        mode: "image",
        video: { modelId: soundTrueOnly.id, sound: false, resolution: base.resolutions[0]!.id },
      })]]));

      const { promptBar } = await import("@/features/prompt-bar/store");
      promptBar.setUser("u1");
      const studio = makeStudio([soundTrueOnly]);

      expect(() => promptBar.setCatalog(studio)).not.toThrow();
      expect(promptBar.get().mode).toBe("image");
      expect(promptBar.get().video.sound).toBe(true);

      // Попытка переключить звук обратно на false не падает и оставляет рабочий sound: true.
      expect(() => promptBar.setVideoSettings({ sound: false }, studio)).not.toThrow();
      expect(promptBar.get().video.sound).toBe(true);
    });

    it("fitToCatalog переключает на первую рабочую видеомодель, если выбранная без ставок", async () => {
      vi.resetModules();
      const broken: VideoModel = { ...toggleModel(), id: "broken-first", rates: [] };
      const working: VideoModel = structuredClone(videoCatalog.find((m) => m.id !== broken.id)!);
      stubBrowser(new Map([["yk-prompt-draft:u2", JSON.stringify({ mode: "video", video: { modelId: broken.id } })]]));

      const { promptBar } = await import("@/features/prompt-bar/store");
      promptBar.setUser("u2");
      expect(() => promptBar.setCatalog(makeStudio([broken, working]))).not.toThrow();
      expect(promptBar.get().video.modelId).toBe(working.id);
    });
  });

  describe("videoParamGroups", () => {
    it("скрывает переключатель звука, если ставка есть только для sound: true или только для sound: false", () => {
      const base = toggleModel();
      for (const allowedSound of [true, false]) {
        const partial: VideoModel = { ...base, rates: base.rates.filter((r) => r.sound === allowedSound) };
        const studio = makeStudio([partial]);
        const draft = { ...DEFAULT_VIDEO_DRAFT, modelId: partial.id, sound: !allowedSound };
        const plan = videoPlanOf(draft, studio);
        const groups = videoParamGroups(draft, studio, plan, () => {});
        expect(groups.find((g) => g.title === "Звук")).toBeUndefined();
      }
    });

    it("отфильтровывает разрешение без ставки, оставляя только доступное", () => {
      const base = toggleModel();
      const onlyRes = base.resolutions[1]!.id;
      const missingRes = base.resolutions[0]!.id;
      const partial: VideoModel = { ...base, rates: base.rates.filter((r) => r.resolution === onlyRes) };
      const studio = makeStudio([partial]);
      const draft = { ...DEFAULT_VIDEO_DRAFT, modelId: partial.id, resolution: onlyRes };
      const plan = videoPlanOf(draft, studio);
      const groups = videoParamGroups(draft, studio, plan, () => {});
      const resGroup = groups.find((g) => g.title === "Разрешение")!;
      expect(resGroup.options.map((o) => o.value)).toEqual([onlyRes]);
      expect(resGroup.options.map((o) => o.value)).not.toContain(missingRes);
    });
  });

  describe("PromptBar и launch.ts при дырках в ставках", () => {
    it("PromptBar спокойно рендерится при ставке только sound: true и при только 1 разрешении", async () => {
      const base = toggleModel();
      const soundTrueOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.sound === true) };
      const oneResOnly: VideoModel = { ...base, rates: base.rates.filter((r) => r.resolution === base.resolutions[1]!.id) };

      const htmlSound = await renderPromptBarWith(
        makeStudio([soundTrueOnly]),
        { mode: "video", video: { modelId: soundTrueOnly.id, sound: false } },
        "video",
      );
      expect(htmlSound).toContain('data-testid="prompt-bar"');
      expect(htmlSound).not.toContain('data-testid="prompt-bar-mode-unavailable"');

      const htmlRes = await renderPromptBarWith(
        makeStudio([oneResOnly]),
        { mode: "video", video: { modelId: oneResOnly.id, resolution: base.resolutions[0]!.id } },
        "video",
      );
      expect(htmlRes).toContain('data-testid="prompt-bar"');
      expect(htmlRes).not.toContain('data-testid="prompt-bar-mode-unavailable"');
    });

    it("при пустых ставках у всех видеомоделей вкладка картинок жива, а видеорежим и launch.ts не падают", async () => {
      const brokenVideo: VideoModel = { ...toggleModel(), rates: [] };
      const brokenCatalog = makeStudio([brokenVideo]);

      const htmlImage = await renderPromptBarWith(brokenCatalog, { mode: "image" }, "image");
      expect(htmlImage).toContain('data-testid="prompt-bar"');
      expect(htmlImage).toContain('data-mode="image"');
      expect(htmlImage).not.toContain('data-testid="prompt-bar-mode-unavailable"');

      const htmlVideo = await renderPromptBarWith(brokenCatalog, { mode: "video" }, "video");
      expect(htmlVideo).toContain('data-testid="prompt-bar-mode-unavailable"');

      const { promptBar } = await import("@/features/prompt-bar/store");
      const { launchGeneration, promptIssueOf, videoPriceTotalOf, videoRunBlocker } = await import("@/features/prompt-bar/launch");
      const videoState = { ...promptBar.get(), mode: "video" as const, prompt: "кот" };

      expect(promptIssueOf(videoState, brokenCatalog)).toBeNull();
      expect(videoPriceTotalOf(videoState, brokenCatalog)).toBeNull();
      expect(videoRunBlocker(videoState, brokenCatalog)).toBeNull();
      const res = await launchGeneration(new QueryClient(), videoState, brokenCatalog);
      expect(res).toEqual({ ok: false, message: "Видео сейчас недоступно" });
    });
  });
});
