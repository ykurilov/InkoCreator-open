import { afterEach, describe, expect, it, vi } from "vitest";
import { publicCatalog, qualityResolutions, type PublicCatalog } from "@shared/catalog";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import type { PublicVideoCatalog } from "@shared/video-types";

// Код страницы и каталог с сервера бывают разных версий: вкладка открыта до выкладки и обновила каталог после неё,
// или страница загрузилась в момент переключения копий. Студия всё равно открывается, а сочетания без цены не выбираются.
// Журнал прода 11.12.2026: «У модели kling-4.0 нет режима для кадров [] …» и «Нет цены: ideogram-4.6 very_low 4K 1:1».

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

type StudioCatalog = PublicCatalog & { video: PublicVideoCatalog };

const markup = 1;

function currentCatalog(): StudioCatalog {
  return structuredClone({ ...publicCatalog(markup), video: { priceVersion: videoPriceVersion(markup, videoCatalog), models: videoCatalog } });
}

/** Каталог видео прежней версии: у режимов ещё нет поля «аудио» (до референсов-аудио FLUX 3.1 Video). */
function catalogWithoutAudioFlags(): StudioCatalog {
  const catalog = currentCatalog();
  for (const model of catalog.video.models) {
    for (const mode of model.modes) delete (mode as { audios?: boolean }).audios;
  }
  return catalog;
}

/** Каталог картинок с дырой: качество «Максимум» без ограничения разрешений, но цены «Максимум 4K» нет. */
function catalogWithUnpricedMax4K(): StudioCatalog {
  const catalog = currentCatalog();
  delete catalog.priceTable.models["gpt-image-2.6-flare"]!.base.max!["4K"];
  return catalog;
}

function stubStorage(saved: Map<string, string>) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
}

/** Стартовый ответ сервера с этим каталогом — через настоящую загрузку стартового ответа. */
async function bootstrapWith(catalog: StudioCatalog) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ catalog }), { status: 200, headers: { "content-type": "application/json" } })),
  );
  const { fetchBootstrap, guardCatalogsWith } = await import("@/lib/bootstrap");
  // Как на странице: вход подключает проверку каталога (src/main.tsx).
  const { guardCatalog } = await import("@/lib/catalog-guard");
  guardCatalogsWith(guardCatalog);
  return (await fetchBootstrap()).catalog;
}

async function storeWithDraft(draft: unknown) {
  vi.resetModules();
  stubStorage(new Map([["yk-prompt-draft:anna", JSON.stringify(draft)]]));
  const store = await import("@/features/prompt-bar/store");
  const launch = await import("@/features/prompt-bar/launch");
  const videoDraft = await import("@/features/prompt-bar/video-draft");
  store.promptBar.setUser("anna");
  return { ...store, ...launch, videoPlanOf: videoDraft.videoPlanOf };
}

afterEach(() => vi.unstubAllGlobals());

describe("каталог другой версии, чем код страницы", () => {
  it("каталог той же версии проходит без изменений", async () => {
    const { guardCatalog } = await import("@/lib/catalog-guard");
    const catalog = currentCatalog();
    expect(guardCatalog(catalog)).toEqual(catalog);
  });

  it("режимы видео без поля «аудио» — студия открывается, Kling 4.0 считается", async () => {
    const { promptBar, videoPlanOf, priceTotalOf } = await storeWithDraft({ prompt: "кот", mode: "video", video: { modelId: "kling-4.0" } });
    const catalog = await bootstrapWith(catalogWithoutAudioFlags());
    expect(() => promptBar.setCatalog(catalog)).not.toThrow();
    const state = promptBar.get();
    expect(state.video.modelId).toBe("kling-4.0");
    expect(videoPlanOf(state.video, catalog).price.total).toBeGreaterThan(0);
    expect(priceTotalOf(state, catalog)).not.toBeNull();
  });

  it("модель видео без режима «только по тексту» — не предлагается, студия переходит на другую", async () => {
    const broken = currentCatalog();
    const kling = broken.video.models.find((model) => model.id === "kling-4.0")!;
    kling.modes = kling.modes.filter((mode) => mode.frames.length > 0 || mode.references || mode.videos);
    const { promptBar, videoPlanOf } = await storeWithDraft({ prompt: "кот", mode: "video", video: { modelId: "kling-4.0" } });
    const catalog = await bootstrapWith(broken);
    expect(() => promptBar.setCatalog(catalog)).not.toThrow();
    const state = promptBar.get();
    expect(catalog.video.models.map((model) => model.id)).not.toContain("kling-4.0");
    expect(state.video.modelId).not.toBe("kling-4.0");
    expect(() => videoPlanOf(state.video, catalog)).not.toThrow();
  });

  it("«Максимум 4K» без цены — его нельзя выбрать: сохранённый выбор переходит на ближайшее с ценой", async () => {
    const { promptBar, priceTotalOf } = await storeWithDraft({
      prompt: "логотип",
      modelId: "gpt-image-2.6-flare",
      quality: "max",
      resolution: "4K",
      aspect: "1:1",
      count: 1,
    });
    const catalog = await bootstrapWith(catalogWithUnpricedMax4K());
    const gpt = catalog.models.find((model) => model.id === "gpt-image-2.6-flare")!;
    expect(qualityResolutions(gpt, "max")).not.toContain("4K");
    promptBar.setCatalog(catalog);
    const state = promptBar.get();
    expect(state.modelId).toBe("gpt-image-2.6-flare");
    expect(priceTotalOf(state, catalog)).not.toBeNull();
  });

  it("сочетание без цены в меню качества, разрешения и пропорций видно, но не выбирается", async () => {
    // Дыра может быть и в одной пропорции: у разрешения остальные пропорции с ценой, поэтому проверка каталога его оставляет.
    const broken = currentCatalog();
    delete broken.priceTable.models["gpt-image-2.6-flare"]!.base.low!["4K"]!["1:1"];
    const { promptBar, settingUnavailable, priceTotalOf } = await storeWithDraft({
      prompt: "логотип",
      modelId: "gpt-image-2.6-flare",
      quality: "low",
      resolution: "4K",
      aspect: "16:9",
      count: 1,
    });
    const catalog = await bootstrapWith(broken);
    promptBar.setCatalog(catalog);
    const state = promptBar.get();
    expect(priceTotalOf(state, catalog)).not.toBeNull();
    expect(settingUnavailable(state, { aspect: "1:1" }, catalog)).toMatch(/цены/);
    expect(settingUnavailable(state, { aspect: "3:4" }, catalog)).toBeNull();
    expect(settingUnavailable({ ...state, aspect: "1:1", resolution: "2K" }, { resolution: "4K" }, catalog)).toMatch(/цены/);
    expect(settingUnavailable({ ...state, aspect: "1:1", resolution: "4K", quality: "medium" }, { quality: "low" }, catalog)).toMatch(/цены/);
    expect(settingUnavailable(state, { quality: "high" }, catalog)).toBeNull();
  });

  it("подпись «от …» в списке моделей не падает на сочетании без цены и берёт только настоящие цены", async () => {
    const { lowestPriceOf } = await storeWithDraft(null);
    const catalog = catalogWithUnpricedMax4K();
    const gpt = catalog.models.find((model) => model.id === "gpt-image-2.6-flare")!;
    const price = lowestPriceOf(gpt, catalog);
    expect(price).toBe(lowestPriceOf(currentCatalog().models.find((model) => model.id === "gpt-image-2.6-flare")!, currentCatalog()));
    expect(price).toBeGreaterThan(0);
  });
});
