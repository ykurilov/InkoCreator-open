import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@ykurilov/ds-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { publicCatalog } from "@shared/catalog";
import { REFERENCE_LIMITS } from "@shared/limits";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import type { Bootstrap } from "@/lib/bootstrap";
import type { StudioCatalog } from "@/features/prompt-bar/store";

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

function stubStorage(saved = new Map<string, string>(), compact = false) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({
      matches: compact,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

function fullCatalog(): Bootstrap["catalog"] {
  const base = publicCatalog(1);
  return {
    ...base,
    video: { priceVersion: videoPriceVersion(1, videoCatalog), models: videoCatalog },
  };
}

function emptyCatalog(): Bootstrap["catalog"] {
  const base = fullCatalog();
  return {
    ...base,
    models: [],
    video: { ...base.video, models: [] },
  };
}

function makeBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  return {
    user: {
      id: "00000000-0000-4000-8000-000000000001",
      email: "user@example.com",
      name: "Тест",
      role: "user",
      mcpEnabled: false,
    },
    balance: 100,
    expiring: { amount: 0, expiresAt: null },
    catalog: emptyCatalog(),
    feed: { items: [], nextCursor: null },
    limits: REFERENCE_LIMITS,
    modelSets: {
      image: { models: [], orderMode: "usage", removed: [] },
      video: { models: [], orderMode: "usage", removed: [] },
      usage: { image: {}, video: {} },
      novelties: [],
    },
    ...overrides,
  };
}

async function renderPromptBar(bootstrap: Bootstrap, mode?: "image" | "video", compact = false): Promise<string> {
  vi.resetModules();
  stubStorage(new Map(), compact);
  const { primeCache } = await import("@/lib/bootstrap");
  const { promptBar } = await import("@/features/prompt-bar/store");
  const { PromptBar } = await import("@/features/prompt-bar/PromptBar");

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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PromptBar и store при пустом или частичном каталоге", () => {
  it("store.setCatalog не падает на пустом каталоге и при переключении режимов", async () => {
    vi.resetModules();
    stubStorage();
    const { promptBar, withSettings } = await import("@/features/prompt-bar/store");
    const { videoPriceTotalOf, promptIssueOf } = await import("@/features/prompt-bar/launch");

    const empty = emptyCatalog();
    promptBar.setUser("u-empty");
    expect(() => promptBar.setCatalog(empty)).not.toThrow();
    expect(promptBar.imageModel()).toBeNull();
    expect(promptBar.videoModel()).toBeNull();
    expect(() => promptBar.setMode("video")).not.toThrow();
    expect(() => promptBar.setMode("image")).not.toThrow();
    expect(() => withSettings(promptBar.get(), { resolution: "2K" }, empty)).not.toThrow();
    expect(videoPriceTotalOf(promptBar.get(), empty)).toBeNull();
    expect(promptIssueOf({ ...promptBar.get(), mode: "video" }, empty)).toBeNull();
  });

  it("store.setCatalog переключает на доступный режим, если текущий пуст", async () => {
    vi.resetModules();
    stubStorage();
    const { promptBar } = await import("@/features/prompt-bar/store");

    const full = fullCatalog();
    const videoOnly: StudioCatalog = { ...full, models: [] };
    const imageOnly: StudioCatalog = { ...full, video: { ...full.video, models: [] } };

    promptBar.setUser("u-partial");
    expect(promptBar.get().mode).toBe("image");
    promptBar.setCatalog(videoOnly);
    expect(promptBar.get().mode).toBe("video");

    promptBar.setCatalog(imageOnly);
    expect(promptBar.get().mode).toBe("image");
  });

  it("клиент без набора ключей видит сообщение generationBlocked без админской ссылки", async () => {
    const message = "Генерация пока не подключена: администратор ещё не назначил вам набор ключей";
    const html = await renderPromptBar(
      makeBootstrap({
        generationBlocked: { code: "no_key_set", message },
      }),
    );
    expect(html).toContain('data-testid="generation-blocked"');
    expect(html).toContain(message);
    expect(html).not.toContain("/settings/admin/keys");
  });

  it("админ без набора ключей видит сообщение generationBlocked и ссылку на ключи и наборы", async () => {
    const message = "Генерация пока не подключена: администратор ещё не назначил вам набор ключей";
    const html = await renderPromptBar(
      makeBootstrap({
        user: {
          id: "00000000-0000-4000-8000-000000000002",
          email: "admin@example.com",
          name: "Админ",
          role: "admin",
          mcpEnabled: true,
        },
        generationBlocked: { code: "no_key_set", message },
      }),
    );
    expect(html).toContain('data-testid="generation-blocked"');
    expect(html).toContain(message);
    expect(html).toContain('href="/settings/admin/keys"');
    expect(html).toContain("Открыть ключи и наборы");
  });

  it("каталог только с картинками: переключение на видео не падает и оставляет переключатель режима", async () => {
    const full = fullCatalog();
    const imageOnly: Bootstrap["catalog"] = { ...full, video: { ...full.video, models: [] } };
    const html = await renderPromptBar(makeBootstrap({ catalog: imageOnly }), "video");
    expect(html).toContain('data-testid="mode-switch"');
    expect(html).toContain('data-testid="prompt-bar-mode-unavailable"');
    expect(html).toContain("Модели видео недоступны");
  });

  it("каталог только с видео: переключение на картинки не падает и оставляет переключатель режима", async () => {
    const full = fullCatalog();
    const videoOnly: Bootstrap["catalog"] = { ...full, models: [] };
    const html = await renderPromptBar(makeBootstrap({ catalog: videoOnly }), "image");
    expect(html).toContain('data-testid="mode-switch"');
    expect(html).toContain('data-testid="prompt-bar-mode-unavailable"');
    expect(html).toContain("Модели изображений недоступны");
  });

  it("видеомодель без картинок-референсов (references=0), но с видео или аудио показывает кнопку добавления референсов", async () => {
    const full = fullCatalog();
    const baseVideo = full.video.models[0]!;
    const clipLimits = full.video.models.find((m) => m.limits.videos !== null)!.limits.videos!;
    const audioLimits = full.video.models.find((m) => m.limits.audios !== null)?.limits.audios ?? { max: 1, durationMs: { max: 30_000 } };
    const withVideoOnly = { ...baseVideo, id: "video-only-ref", limits: { ...baseVideo.limits, references: 0, videos: clipLimits, audios: null } };
    const withAudioOnly = { ...baseVideo, id: "audio-only-ref", limits: { ...baseVideo.limits, references: 0, videos: null, audios: audioLimits } };
    const withNoRefs = { ...baseVideo, id: "no-refs", limits: { ...baseVideo.limits, references: 0, videos: null, audios: null } };

    const htmlVideo = await renderPromptBar(makeBootstrap({ catalog: { ...full, video: { ...full.video, models: [withVideoOnly] } } }), "video");
    expect(htmlVideo).toContain('data-testid="reference-add"');

    const htmlAudio = await renderPromptBar(makeBootstrap({ catalog: { ...full, video: { ...full.video, models: [withAudioOnly] } } }), "video");
    expect(htmlAudio).toContain('data-testid="reference-add"');

    const htmlNone = await renderPromptBar(makeBootstrap({ catalog: { ...full, video: { ...full.video, models: [withNoRefs] } } }), "video");
    expect(htmlNone).not.toContain('data-testid="reference-add"');
  });

  it("при валюте клиента сообщение о нехватке баланса пишет «Недостаточно средств», а без валюты — «Не хватает кредитов»", async () => {
    const creditsCatalog = fullCatalog();
    const rubCatalog: Bootstrap["catalog"] = { ...creditsCatalog, creditCurrency: "RUB", creditScale: 1 / 500 };

    const creditsDesktop = await renderPromptBar(makeBootstrap({ balance: 0, catalog: creditsCatalog }), "image", false);
    expect(creditsDesktop).toContain("Не хватает кредитов");
    expect(creditsDesktop).not.toContain("Недостаточно средств");

    const rubDesktopZero = await renderPromptBar(makeBootstrap({ balance: 0, catalog: rubCatalog }), "image", false);
    expect(rubDesktopZero).toContain("Недостаточно средств");
    expect(rubDesktopZero).not.toContain("Не хватает кредитов");

    const rubMobileLow = await renderPromptBar(makeBootstrap({ balance: 1, catalog: rubCatalog }), "image", true);
    expect(rubMobileLow).toMatch(/Недостаточно средств: на счёте 0,002[\s\u00A0\u202F]₽/);
    expect(rubMobileLow).not.toContain("Не хватает кредитов");
  });
});
