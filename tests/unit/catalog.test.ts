import { describe, expect, it } from "vitest";
import {
  AUTO_ASPECT,
  IMAGE_EL_MODELS,
  MODELS,
  aspectChoices,
  autoResolutions,
  findModel,
  imagePriceTable,
  publicCatalog,
  sizeOf,
  validateParams,
  type Aspect,
  type Size,
} from "@shared/catalog";
import { ELEVENLABS_PRICES } from "@shared/pricing";

const ASPECTS: Aspect[] = ["1:1", "3:4", "4:3", "9:16", "16:9"];
const PRICE_TABLE = imagePriceTable();

const size = (text: string): Size => {
  const [width, height] = text.split("×").map(Number);
  return { width: width!, height: height! };
};

const GPT_SIZES = {
  "1K": ["1024×1024", "768×1024", "1024×768", "720×1280", "1280×720"],
  "2K": ["2048×2048", "1536×2048", "2048×1536", "1152×2048", "2048×1152"],
  "4K": ["2880×2880", "2448×3264", "3264×2448", "2160×3840", "3840×2160"],
};
const NANO_BANANA_SIZES = {
  "1K": ["1024×1024", "896×1200", "1200×896", "768×1376", "1376×768"],
  "2K": ["2048×2048", "1792×2400", "2400×1792", "1536×2752", "2752×1536"],
  "4K": ["4096×4096", "3584×4800", "4800×3584", "3072×5504", "5504×3072"],
};
const NANO_BANANA_3_SIZES = {
  "1K": ["1024×1024", "864×1152", "1152×864", "756×1344", "1344×756"],
  "2K": ["2048×2048", "1752×2336", "2336×1752", "1530×2720", "2720×1530"],
  "4K": ["4096×4096", "3504×4672", "4672×3504", "3060×5440", "5440×3060"],
};
const SEEDREAM_SIZES = {
  "1K": ["1024×1024", "864×1152", "1152×864", "800×1424", "1424×800"],
  "2K": ["2048×2048", "1776×2368", "2368×1776", "1584×2816", "2816×1584"],
};

const valid = {
  modelId: "gpt-image-2.5-flare",
  quality: "medium",
  resolution: "2K",
  aspect: "3:4",
  count: 2,
  referenceCount: 1,
};

describe("каталог моделей", () => {
  it("31 модель ElevenLabs MCP, GPT 2.6 — первой, у каждой есть подпись и цена в ELEVENLABS_PRICES", () => {
    expect(MODELS).toHaveLength(31);
    expect(MODELS.map((m) => [m.id, m.name])).toEqual([
      ["gpt-image-2.6-sunburst", "GPT Image 2.6 Sunburst"],
      ["gpt-image-2.6-flare", "GPT Image 2.6 Flare"],
      ["gpt-image-2.5-sunburst", "GPT Image 2.5 Sunburst"],
      ["gpt-image-2.5-flare", "GPT Image 2.5 Flare"],
      ["gpt-image-2", "GPT Image 2"],
      ["nano-banana-3", "Nano Banana 3"],
      ["nano-banana-2.1", "Nano Banana 2.1"],
      ["nano-banana-pro", "Nano Banana Pro"],
      ["nano-banana-2", "Nano Banana 2"],
      ["nano-banana-2-lite", "Nano Banana 2 Lite"],
      ["nano-banana", "Nano Banana"],
      ["seedream-5.5", "Seedream 5.5"],
      ["seedream-5.0-pro", "Seedream 5.0 Pro"],
      ["ideogram-4.6", "Ideogram 4.6"],
      ["bytedance-seedream-5-lite", "Seedream 5 Lite"],
      ["bytedance-seedream-4.5", "Seedream 4.5"],
      ["bytedance-seedream-4", "Seedream 4"],
      ["flux-3-image", "FLUX 3 Image"],
      ["flux-2-pro", "FLUX.2 Pro"],
      ["flux-1-kontext", "FLUX.1 Kontext Pro"],
      ["recraft-v4.1", "Recraft V4.1"],
      ["recraft-v4.1-flash", "Recraft V4.1 Flash"],
      ["recraft-v4.1-pro-vector", "Recraft V4.1 Pro Vector"],
      ["recraft-v4", "Recraft V4"],
      ["ideogram-4.5", "Ideogram 4.5"],
      ["krea-3", "Krea 3"],
      ["krea-2-large", "Krea 2 Large"],
      ["krea-2-medium", "Krea 2 Medium"],
      ["muse-image-2", "Muse Image 2"],
      ["runway-gen4-image", "Runway Gen-4 Image"],
      ["wan-2.5-preview-image", "Wan 2.5 Image"],
    ]);
    for (const model of MODELS) {
      expect(model.note.length).toBeGreaterThan(0);
      expect(ELEVENLABS_PRICES.images[IMAGE_EL_MODELS[model.id]]).toBeDefined();
    }
  });

  it("качество: четыре уровня у GPT 2.5/2.6, три у GPT 2 и Ideogram 4.5, нет у Nano Banana и Seedream", () => {
    const gpt = [
      { id: "low", label: "Черновик" },
      { id: "medium", label: "Обычное" },
      { id: "high", label: "Высокое" },
      { id: "max", label: "Максимум" },
    ];
    expect(findModel("gpt-image-2.5-sunburst")!.qualities).toEqual(gpt);
    expect(findModel("gpt-image-2.5-flare")!.qualities).toEqual(gpt);
    expect(findModel("gpt-image-2")!.qualities).toEqual(gpt.slice(0, 3));
    expect(findModel("ideogram-4.5")!.qualities).toEqual(gpt.slice(0, 3));
    for (const id of ["nano-banana-3", "nano-banana-2.1", "nano-banana-pro", "seedream-5.5", "seedream-5.0-pro", "ideogram-4.6"]) {
      expect(findModel(id)!.qualities).toEqual([]);
    }
  });

  it("разрешения: у Seedream 5.x и Ideogram нет 4K; у GPT и Nano Banana 2.1/3/Pro есть 4K", () => {
    for (const id of ["seedream-5.5", "seedream-5.0-pro", "ideogram-4.6"]) expect(findModel(id)!.resolutions).toEqual(["1K", "2K"]);
    for (const id of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "nano-banana-3", "nano-banana-2.1", "nano-banana-pro", "flux-3-image"]) {
      expect(findModel(id)!.resolutions).toEqual(["1K", "2K", "4K"]);
    }
  });

  it("у всех пять базовых пропорций (кроме Recraft Vector и Krea 2), до 4 вариантов и свой лимит референсов", () => {
    const customAspects = new Set(["recraft-v4.1-pro-vector", "krea-2-large", "krea-2-medium"]);
    for (const model of MODELS) {
      if (!customAspects.has(model.id)) expect(model.aspects, model.id).toEqual(expect.arrayContaining(ASPECTS));
      expect(model.maxCount).toBe(4);
    }
    expect(findModel("recraft-v4.1-pro-vector")!.aspects).not.toContain("16:9");
    expect(findModel("recraft-v4.1-pro-vector")!.aspects).not.toContain("9:16");
    expect(findModel("krea-2-large")!.aspects).not.toContain("3:4");
    expect(findModel("krea-2-medium")!.aspects).not.toContain("3:4");
    expect(MODELS.map((m) => m.maxReferences)).toEqual([
      10, 10, 10, 10, 10, 14, 14, 10, 14, 14, 5, 10, 10, 10,
      10, 10, 10, 10, 10, 1, 0, 0, 0, 10, 10, 10, 10, 10, 10, 3, 4,
    ]);
  });

  it.each([
    ["gpt-image-2.5-sunburst", GPT_SIZES],
    ["gpt-image-2.5-flare", GPT_SIZES],
    ["nano-banana-3", NANO_BANANA_3_SIZES],
    ["nano-banana-2.1", NANO_BANANA_SIZES],
    ["nano-banana-pro", NANO_BANANA_SIZES],
    ["seedream-5.5", SEEDREAM_SIZES],
    ["seedream-5.0-pro", SEEDREAM_SIZES],
  ] as const)("пиксели %s точно по таблице", (modelId, table) => {
    for (const [resolution, sizes] of Object.entries(table)) {
      ASPECTS.forEach((aspect, i) => {
        expect(sizeOf(modelId, resolution, aspect), `${resolution} ${aspect}`).toEqual(size(sizes[i]!));
      });
    }
    expect(Object.keys(findModel(modelId)!.sizes)).toEqual(Object.keys(table));
  });

  it("sizeOf бросает ошибку на то, чего у модели нет", () => {
    expect(() => sizeOf("seedream-5.5", "4K", "1:1")).toThrow();
    expect(() => sizeOf("no-such-model", "1K", "1:1")).toThrow();
    expect(() => sizeOf("nano-banana-2.1", "1K", "2:1")).toThrow();
  });
});

describe("validateParams (FR-013)", () => {
  it("допустимые параметры — пустой список", () => {
    expect(validateParams(valid)).toEqual([]);
    expect(validateParams({ ...valid, modelId: "nano-banana-pro", quality: undefined, resolution: "4K" })).toEqual([]);
    expect(validateParams({ ...valid, modelId: "nano-banana", quality: undefined, resolution: "1K", referenceCount: 5 })).toEqual([]);
    expect(validateParams({ ...valid, quality: "max", count: 4, referenceCount: 10 })).toEqual([]);
  });

  it.each([
    ["неизвестная модель", { modelId: "dall-e" }, "modelId"],
    ["качество, которого нет у модели", { modelId: "gpt-image-2", quality: "max" }, "quality"],
    ["качество у Nano Banana", { modelId: "nano-banana-2.1", quality: "low" }, "quality"],
    ["нет качества у GPT", { quality: undefined }, "quality"],
    ["4K у Seedream", { modelId: "seedream-5.0-pro", quality: undefined, resolution: "4K" }, "resolution"],
    ["неизвестное разрешение", { resolution: "8K" }, "resolution"],
    ["чужая пропорция", { aspect: "2:1" }, "aspect"],
    ["ноль вариантов", { count: 0 }, "count"],
    ["пять вариантов", { count: 5 }, "count"],
    ["дробное число вариантов", { count: 1.5 }, "count"],
    ["6 референсов у Nano Banana", { modelId: "nano-banana", quality: undefined, resolution: "1K", referenceCount: 6 }, "referenceCount"],
    ["11 референсов у GPT", { referenceCount: 11 }, "referenceCount"],
    ["11 референсов у Seedream", { modelId: "seedream-5.5", quality: undefined, referenceCount: 11 }, "referenceCount"],
    ["11 референсов у Nano Banana Pro", { modelId: "nano-banana-pro", quality: undefined, referenceCount: 11 }, "referenceCount"],
    ["15 референсов у Nano Banana 3", { modelId: "nano-banana-3", quality: undefined, referenceCount: 15 }, "referenceCount"],
    ["референс у Recraft V4.1", { modelId: "recraft-v4.1", quality: undefined, referenceCount: 1 }, "referenceCount"],
    ["отрицательное число референсов", { referenceCount: -1 }, "referenceCount"],
    ["прозрачный фон у модели, которая его не умеет", { modelId: "flux-3-image", quality: undefined, background: "transparent" }, "background"],
    ["неизвестный фон у Seedream 5.5", { modelId: "seedream-5.5", quality: undefined, background: "blue" }, "background"],
  ])("отклоняет: %s", (_name, patch, path) => {
    const issues = validateParams({ ...valid, ...patch });
    expect(issues.map((issue) => issue.path)).toContain(path);
    for (const issue of issues) expect(issue.message.length).toBeGreaterThan(0);
  });
});

describe("validateParams: сообщение называет значения, которые параметр принимает", () => {
  const messageOf = (patch: Partial<Parameters<typeof validateParams>[0]>, path: string) => validateParams({ ...valid, ...patch }).find((i) => i.path === path)?.message ?? "";

  it("качество — значения (low, medium…), подпись рядом; по подписи «Черновик» параметр не принимается", () => {
    const message = messageOf({ quality: "Черновик" }, "quality");
    for (const id of ["low", "medium", "high", "max"]) expect(message).toContain(id);
    expect(message).toContain("Черновик");
    expect(validateParams({ ...valid, quality: "Черновик" }).map((i) => i.path)).toContain("quality");
  });

  it("каждое названное в сообщении значение действительно принимается", () => {
    for (const model of MODELS.filter((m) => m.qualities.length > 0)) {
      const message = messageOf({ modelId: model.id, quality: "нет-такого" }, "quality");
      for (const q of model.qualities) {
        expect(message, model.id).toContain(q.id);
        expect(validateParams({ ...valid, modelId: model.id, quality: q.id, resolution: model.resolutions[0]!, aspect: model.aspects[0]! }).map((i) => i.path)).not.toContain("quality");
      }
    }
  });
});

describe("Без фона (прозрачный фон)", () => {
  const GPT = ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"];

  it("умеют четыре GPT Image, Nano Banana 3, Seedream 5.5 и Ideogram 4.6", () => {
    expect(MODELS.filter((m) => m.transparency).map((m) => m.id)).toEqual([...GPT, "nano-banana-3", "seedream-5.5", "ideogram-4.6"]);
  });

  it("Nano Banana 3 принимает прозрачный фон с референсами (до 14), «Авто», 4K и несколькими вариантами", () => {
    const nano = { ...valid, modelId: "nano-banana-3", quality: undefined, background: "transparent" };
    expect(validateParams(nano)).toEqual([]);
    expect(validateParams({ ...nano, aspect: AUTO_ASPECT, resolution: "4K", referenceCount: 14, count: 4 })).toEqual([]);
    expect(validateParams({ ...nano, aspect: AUTO_ASPECT, resolution: "1K", referenceCount: 0 })).toEqual([]);
    expect(validateParams({ ...nano, resolution: "8K" }).map((issue) => issue.path)).toContain("resolution");
    expect(validateParams({ ...nano, referenceCount: 15 }).map((issue) => issue.path)).toContain("referenceCount");
  });

  it("у Nano Banana 2.1 и Pro прозрачного фона нет", () => {
    for (const modelId of ["nano-banana-2.1", "nano-banana-pro"]) {
      expect(validateParams({ ...valid, modelId, quality: undefined, background: "transparent" }), modelId).toEqual([{ path: "background", message: `У ${findModel(modelId)!.name} нет прозрачного фона` }]);
    }
  });

  it.each(GPT)("%s принимает прозрачный фон при любом качестве, с референсами (до 10), 4K и несколькими вариантами", (modelId) => {
    for (const quality of ["low", "medium", "high", "max"]) {
      expect(validateParams({ ...valid, modelId, quality, background: "transparent" }), quality).toEqual([]);
    }
    expect(validateParams({ ...valid, modelId, background: "transparent", resolution: "4K", referenceCount: 10, count: 4 })).toEqual([]);
  });

  it("Seedream 5.5 принимает прозрачный фон с референсами, «Авто» и несколькими вариантами", () => {
    const seedream = { ...valid, modelId: "seedream-5.5", quality: undefined, background: "transparent" };
    expect(validateParams(seedream)).toEqual([]);
    expect(validateParams({ ...seedream, aspect: AUTO_ASPECT, resolution: "2K", referenceCount: 3, count: 4 })).toEqual([]);
  });

  it("у модели без прозрачного фона — понятная причина", () => {
    const issues = validateParams({ ...valid, modelId: "flux-3-image", quality: undefined, background: "transparent" });
    expect(issues).toEqual([{ path: "background", message: "У FLUX 3 Image нет прозрачного фона" }]);
  });
});

describe("publicCatalog", () => {
  it("отдаёт версию цен, наценку, таблицу ElevenLabs и все 31 модель", () => {
    const catalog = publicCatalog(1.5);
    expect(catalog.priceVersion).toBe(PRICE_TABLE.version);
    expect(catalog.markup).toBe(1.5);
    expect(catalog.priceTable).toEqual(PRICE_TABLE);
    expect(catalog.models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id));
  });
});

describe("«Авто» (пропорции выбирает модель)", () => {
  const auto = (patch: Partial<typeof valid>) => validateParams({ ...valid, aspect: AUTO_ASPECT, ...patch });

  it("GPT Image 2.6 Flare принимает только явные пропорции", () => {
    const flare = findModel("gpt-image-2.6-flare")!;
    for (const refs of [0, 1]) expect(aspectChoices(flare, "1K", refs)).toEqual(flare.aspects);
  });

  it("Остальные GPT Image: «Авто» только при 1K (с референсами и без)", () => {
    for (const id of ["gpt-image-2.6-sunburst", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"]) {
      const model = findModel(id)!;
      expect(autoResolutions(model, 0), id).toEqual(["1K"]);
      expect(autoResolutions(model, 1), id).toEqual(["1K"]);
    }
  });

  it("Seedream 5.0 Pro: «Авто» только с референсами — кадр по форме референса", () => {
    expect(autoResolutions(findModel("seedream-5.0-pro")!, 0)).toEqual([]);
    expect(autoResolutions(findModel("seedream-5.0-pro")!, 1)).toEqual(["1K", "2K"]);
    const pro = findModel("seedream-5.0-pro")!;
    expect(aspectChoices(pro, "1K", 0)).toEqual(pro.aspects);
    expect(aspectChoices(pro, "2K", 1)[0]).toBe(AUTO_ASPECT);
    const issues = auto({ modelId: "seedream-5.0-pro", quality: undefined, resolution: "1K", referenceCount: 0 });
    expect(issues.map((issue) => issue.message)).toEqual(["«Авто» у Seedream 5.0 Pro — только с референсом"]);
    expect(auto({ modelId: "seedream-5.0-pro", quality: undefined, resolution: "2K", referenceCount: 2 })).toEqual([]);
  });

  it("Seedream 5.5: «Авто» при 1K и 2K и без референсов", () => {
    const model = findModel("seedream-5.5")!;
    expect(autoResolutions(model, 0)).toEqual(["1K", "2K"]);
    expect(autoResolutions(model, 1)).toEqual(["1K", "2K"]);
    expect(auto({ modelId: "seedream-5.5", quality: undefined, resolution: "2K", referenceCount: 0 })).toEqual([]);
  });

  it("Nano Banana 3: «Авто» без референсов при 1K, с референсами — при любом разрешении", () => {
    const model = findModel("nano-banana-3")!;
    expect(autoResolutions(model, 0)).toEqual(["1K"]);
    expect(autoResolutions(model, 1)).toEqual(["1K", "2K", "4K"]);
    expect(auto({ modelId: "nano-banana-3", quality: undefined, resolution: "1K", referenceCount: 0 })).toEqual([]);
    expect(auto({ modelId: "nano-banana-3", quality: undefined, resolution: "4K", referenceCount: 0 })[0]?.message).toMatch(/только 1K/);
    expect(auto({ modelId: "nano-banana-3", quality: undefined, resolution: "4K", referenceCount: 2 })).toEqual([]);
  });

  it("«Авто» первым в списке, только при разрешении, где оно работает", () => {
    const nano = findModel("nano-banana-2.1")!;
    expect(aspectChoices(nano, "1K", 0)).toEqual([AUTO_ASPECT, ...nano.aspects]);
    expect(aspectChoices(nano, "2K", 0)).toEqual(nano.aspects);
    expect(aspectChoices(nano, "4K", 2)[0]).toBe(AUTO_ASPECT);
  });

  it("validateParams: допустимое — пусто, недопустимое — понятная причина", () => {
    expect(auto({ resolution: "1K", referenceCount: 0 })).toEqual([]);
    expect(auto({ modelId: "nano-banana-pro", quality: undefined, resolution: "4K", referenceCount: 1 })).toEqual([]);
    expect(auto({ resolution: "2K", referenceCount: 3 })[0]?.message).toMatch(/только 1K/);
    expect(auto({ modelId: "nano-banana-pro", quality: undefined, resolution: "2K", referenceCount: 0 })[0]?.message).toMatch(/выше — с референсом/);
  });

  it("у «Авто» нет точного размера", () => {
    expect(sizeOf("gpt-image-2.5-flare", "1K", AUTO_ASPECT)).toBeNull();
  });
});
