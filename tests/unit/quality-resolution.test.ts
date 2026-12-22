import { afterEach, describe, expect, it, vi } from "vitest";
import { findModel, publicCatalog, qualityResolutionIssue, validateParams, type CatalogModel, type PublicCatalog } from "@shared/catalog";

// Качество, которое работает не при всех разрешениях: ограничение записано в описании качества модели,
// а проверяют его одни и те же функции — сервер и панель.

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));

const catalog = publicCatalog(1);
const gpt = findModel("gpt-image-2.6-flare")!;

function catalogWithLimitedQuality(): PublicCatalog {
  const next = structuredClone(catalog);
  const model = next.models.find((m) => m.id === "gpt-image-2.6-flare")!;
  model.qualities = model.qualities.map((q) => (q.id === "low" ? { ...q, resolutions: ["1K", "2K"] } : q));
  delete next.priceTable.models["gpt-image-2.6-flare"]!.base.low!["4K"];
  return next;
}

describe("общий запрет сочетания качества и разрешения", () => {
  it("ограничение — из описания качества модели, а не из имени модели", () => {
    const model: CatalogModel = {
      ...gpt,
      qualities: [
        { id: "low", label: "Быстро", resolutions: ["1K"] },
        { id: "high", label: "Высокое" },
      ],
    };
    expect(qualityResolutionIssue(model, "low", "1K")).toBeNull();
    expect(qualityResolutionIssue(model, "low", "2K")).toBe("Качество «Быстро» — только при 1K");
    expect(qualityResolutionIssue(model, "high", "4K")).toBeNull();
    expect(qualityResolutionIssue(model, undefined, "4K")).toBeNull();
  });

  it("validateParams отклоняет разрешение, запрещённое для качества", () => {
    const limited = catalogWithLimitedQuality();
    const params = { modelId: "gpt-image-2.6-flare", quality: "low", resolution: "2K", aspect: "1:1", count: 1, referenceCount: 0 };
    expect(validateParams(params, limited.models)).toEqual([]);
    expect(validateParams({ ...params, resolution: "1K" }, limited.models)).toEqual([]);
    expect(validateParams({ ...params, resolution: "4K" }, limited.models)).toEqual([
      { path: "resolution", message: "Качество «Черновик» — только при 1K и 2K" },
    ]);
  });

  it("у моделей встроенного каталога MCP ограничений по качеству нет", () => {
    for (const model of catalog.models) {
      for (const quality of model.qualities) expect(quality.resolutions, `${model.id} ${quality.id}`).toBeUndefined();
    }
  });
});

describe("панель промпта: ограниченное качество и 4K без тупика", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function store() {
    vi.resetModules();
    const limited = catalogWithLimitedQuality();
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
      removeItem: (key: string) => void saved.delete(key),
    });
    const { promptBar } = await import("@/features/prompt-bar/store");
    const { priceTotalOf } = await import("@/features/prompt-bar/launch");
    promptBar.setUser("anna");
    promptBar.setCatalog(limited);
    promptBar.setSettings({ modelId: "gpt-image-2.6-flare", quality: "high", resolution: "4K", aspect: "16:9", count: 1 }, limited);
    return { promptBar, priceTotalOf, limited };
  }

  it("выбрали «Черновик» при 4K — разрешение уступает до 2K, цена считается", async () => {
    const { promptBar, priceTotalOf, limited } = await store();
    promptBar.setSettings({ quality: "low" }, limited);
    expect(promptBar.get()).toMatchObject({ quality: "low", resolution: "2K", aspect: "16:9" });
    expect(priceTotalOf(promptBar.get(), limited)).toBeGreaterThan(0);
  });

  it("выбрали 4K при «Черновике» — уступает качество, до «Обычного»", async () => {
    const { promptBar, limited } = await store();
    promptBar.setSettings({ quality: "low" }, limited);
    promptBar.setSettings({ resolution: "4K" }, limited);
    expect(promptBar.get()).toMatchObject({ quality: "medium", resolution: "4K" });
  });

  it("сменили модель — качество переносится корректно", async () => {
    const { promptBar, limited } = await store();
    promptBar.setSettings({ quality: "low" }, limited);
    promptBar.setSettings({ modelId: "gpt-image-2.6-sunburst" }, limited);
    expect(promptBar.get()).toMatchObject({ modelId: "gpt-image-2.6-sunburst", quality: "low" });
  });
});
