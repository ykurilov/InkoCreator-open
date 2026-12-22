// Каталог моделей картинок ElevenLabs MCP: данные и всё, что их читает (сервер, тесты).
// Типы и лёгкие функции — в catalog-core.ts: первый кусок клиента берёт их оттуда и не тянет сюда таблицы моделей.
import { ELEVENLABS_PRICES, type ElevenLabsPriceTable } from "./elevenlabs-prices.ts";
import type { ModelPrice, PriceTable } from "./price-calc.ts";
import {
  ASPECT_ORDER,
  AUTO_ASPECT,
  autoResolutions,
  qualityResolutionIssue,
  sizeTable,
  type Aspect,
  type CatalogModel,
  type GenerationParamsInput,
  type ModelId,
  type ParamsIssue,
  type PublicCatalog,
  type Resolution,
  type Size,
} from "./catalog-core.ts";

export * from "./catalog-core.ts";

/** Пропорции, у которых есть размер при каждом разрешении, — в порядке ASPECT_ORDER. */
function aspectsOf(sizes: CatalogModel["sizes"]): Aspect[] {
  const tables = Object.values(sizes);
  return ASPECT_ORDER.filter((aspect) => tables.every((table) => table?.[aspect]));
}

/** Таблица без части пропорций (у модели предел строже, чем у той, чьи размеры она берёт). */
function without(sizes: CatalogModel["sizes"], drop: Aspect[]): CatalogModel["sizes"] {
  return Object.fromEntries(
    Object.entries(sizes).map(([r, table]) => [r, Object.fromEntries(Object.entries(table!).filter(([a]) => !drop.includes(a as Aspect)))]),
  );
}

const pickResolutions = (sizes: CatalogModel["sizes"], resolutions: Resolution[]): CatalogModel["sizes"] =>
  Object.fromEntries(resolutions.map((r) => [r, sizes[r]!]));

const GPT_QUALITIES: CatalogModel["qualities"] = [
  { id: "low", label: "Черновик" },
  { id: "medium", label: "Обычное" },
  { id: "high", label: "Высокое" },
  { id: "max", label: "Максимум" },
];

const GPT_SIZES = /* @__PURE__ */ sizeTable(["1K", "2K", "4K"], {
  "1:1": [[1024, 1024], [2048, 2048], [2880, 2880]],
  "4:5": [[832, 1040], [1664, 2080], [2560, 3200]],
  "3:4": [[768, 1024], [1536, 2048], [2448, 3264]],
  "2:3": [[672, 1008], [1376, 2064], [2336, 3504]],
  "9:16": [[720, 1280], [1152, 2048], [2160, 3840]],
  "21:9": [[1344, 576], [2016, 864], [3808, 1632]],
});

const NANO_BANANA_SIZES = /* @__PURE__ */ sizeTable(["1K", "2K", "4K"], {
  "1:1": [[1024, 1024], [2048, 2048], [4096, 4096]],
  "4:5": [[928, 1152], [1856, 2304], [3712, 4608]],
  "3:4": [[896, 1200], [1792, 2400], [3584, 4800]],
  "2:3": [[848, 1264], [1696, 2528], [3392, 5056]],
  "9:16": [[768, 1376], [1536, 2752], [3072, 5504]],
  "21:9": [[1584, 672], [3168, 1344], [6336, 2688]],
  "1:4": [[512, 2064], [1024, 4128], [2048, 8256]],
  "1:8": [[352, 2928], [704, 5856], [1408, 11712]],
});
const NANO_BANANA_PRO_SIZES = /* @__PURE__ */ without(NANO_BANANA_SIZES, ["1:4", "4:1", "1:8", "8:1"]);

const NANO_BANANA_3_SIZES = /* @__PURE__ */ sizeTable(["1K", "2K", "4K"], {
  "1:1": [[1024, 1024], [2048, 2048], [4096, 4096]],
  "4:5": [[895, 1120], [1817, 2272], [3634, 4544]],
  "3:4": [[864, 1152], [1752, 2336], [3504, 4672]],
  "2:3": [[832, 1248], [1664, 2496], [3328, 4992]],
  "9:16": [[756, 1344], [1530, 2720], [3060, 5440]],
  "21:9": [[1493, 640], [3061, 1312], [6122, 2624]],
  "1:4": [[512, 2048], [1024, 4096], [2048, 8192]],
  "1:8": [[352, 2816], [704, 5632], [1408, 11264]],
});

const SEEDREAM_SIZES = /* @__PURE__ */ sizeTable(["1K", "2K"], {
  "1:1": [[1024, 1024], [2048, 2048]],
  "3:4": [[864, 1152], [1776, 2368]],
  "9:16": [[800, 1424], [1584, 2816]],
});

const MCP_BASIC_SIZES = /* @__PURE__ */ sizeTable(["720p", "1080p", "1K", "2K", "3K", "4K"], {
  "1:1": [[720, 720], [1080, 1080], [1024, 1024], [2048, 2048], [3072, 3072], [4096, 4096]],
  "3:4": [[720, 960], [1080, 1440], [864, 1152], [1728, 2304], [2592, 3456], [3456, 4608]],
  "9:16": [[720, 1280], [1080, 1920], [756, 1344], [1530, 2720], [2160, 3840], [3060, 5440]],
});
const MCP_WIDE_SIZES = /* @__PURE__ */ sizeTable(["1K", "2K", "4K"], {
  "1:1": [[1024, 1024], [2048, 2048], [4096, 4096]],
  "4:5": [[896, 1120], [1792, 2240], [3584, 4480]],
  "3:4": [[864, 1152], [1728, 2304], [3456, 4608]],
  "2:3": [[832, 1248], [1664, 2496], [3328, 4992]],
  "9:16": [[756, 1344], [1530, 2720], [3060, 5440]],
  "1:2": [[704, 1408], [1408, 2816], [2816, 5632]],
  "21:9": [[1568, 672], [3136, 1344], [6272, 2688]],
});
const MCP_RECRAFT_SIZES = /* @__PURE__ */ without(pickResolutions(MCP_WIDE_SIZES, ["1K", "2K"]), ["21:9"]);
const MCP_RECRAFT_1K_SIZES = /* @__PURE__ */ without(pickResolutions(MCP_WIDE_SIZES, ["1K"]), ["21:9"]);
const MCP_RECRAFT_VECTOR_SIZES = /* @__PURE__ */ without(MCP_RECRAFT_1K_SIZES, ["9:16", "16:9"]);
const MCP_STANDARD_2K_SIZES = /* @__PURE__ */ without(pickResolutions(MCP_WIDE_SIZES, ["1K", "2K"]), ["1:2", "2:1"]);
const MCP_STANDARD_1K_SIZES = /* @__PURE__ */ without(pickResolutions(MCP_WIDE_SIZES, ["1K"]), ["1:2", "2:1"]);
const MCP_KREA_2_SIZES = /* @__PURE__ */ without(MCP_STANDARD_1K_SIZES, ["5:4", "3:4", "21:9"]);
const MCP_KONTEXT_SIZES = /* @__PURE__ */ without(MCP_STANDARD_1K_SIZES, ["4:5", "5:4"]);

const GPT_AUTO: CatalogModel["auto"] = { withoutReferences: ["1K"], withReferences: ["1K"] };
const GPT_MCP = { qualities: GPT_QUALITIES, sizes: GPT_SIZES, auto: GPT_AUTO, maxReferences: 10, transparency: true as const };

type AutoShorthand = CatalogModel["auto"] | "same" | "ref";
type ModelSpec = Omit<CatalogModel, "aspects" | "qualities" | "resolutions" | "auto" | "maxCount"> & {
  qualities?: CatalogModel["qualities"];
  resolutions?: Resolution[];
  auto?: AutoShorthand;
};

function defineModel(spec: ModelSpec): CatalogModel {
  const resolutions = spec.resolutions ?? (Object.keys(spec.sizes) as Resolution[]);
  const auto: CatalogModel["auto"] =
    spec.auto === undefined || spec.auto === "same"
      ? { withoutReferences: resolutions, withReferences: resolutions }
      : spec.auto === "ref"
        ? { withoutReferences: ["1K"], withReferences: resolutions }
        : spec.auto;
  const { qualities = [], ...rest } = spec;
  return { ...rest, qualities, resolutions, auto, maxCount: 4, aspects: aspectsOf(spec.sizes) };
}

/** 31 модель картинок ElevenLabs MCP. Пропорции модели — те, у которых есть размер при каждом её разрешении. */
export const MODELS: CatalogModel[] = /* @__PURE__ */ [
  defineModel({ id: "gpt-image-2.6-sunburst", name: "GPT Image 2.6 Sunburst", note: "Лучше 2.5 по качеству, но «Черновик» и «Обычное» в 3–4 раза дороже. Аккуратнее Flare на правках, медленнее", ...GPT_MCP }),
  defineModel({ id: "gpt-image-2.6-flare", name: "GPT Image 2.6 Flare", note: "Лучше 2.5 по качеству, но «Черновик» и «Обычное» в 3–4 раза дороже. Быстрее Sunburst при той же цене", ...GPT_MCP, auto: null }),
  defineModel({ id: "gpt-image-2.5-sunburst", name: "GPT Image 2.5 Sunburst", note: "Дешевле 2.6 — для набросков и черновиков. Аккуратнее Flare на правках, но примерно вдвое медленнее", ...GPT_MCP }),
  defineModel({ id: "gpt-image-2.5-flare", name: "GPT Image 2.5 Flare", note: "Дешевле 2.6 — для набросков и черновиков. Быстрее Sunburst при той же цене", ...GPT_MCP }),
  defineModel({ id: "gpt-image-2", name: "GPT Image 2", note: "Прошлое поколение GPT Image: «Черновик» — самый дешёвый у ElevenLabs, «Высокое» — дорогое. Без прозрачного фона, до 10 референсов", qualities: GPT_QUALITIES.slice(0, 3), sizes: GPT_SIZES, auto: GPT_AUTO, maxReferences: 10 }),
  defineModel({ id: "nano-banana-3", name: "Nano Banana 3", note: "Новая Nano Banana: умеет рисовать без фона — для логотипов, наклеек, предметов на вырез. Есть 4K, до 14 референсов", sizes: NANO_BANANA_3_SIZES, auto: "ref", maxReferences: 14, transparency: true }),
  defineModel({ id: "nano-banana-2.1", name: "Nano Banana 2.1", note: "Быстрая и детальная Nano Banana до 4K, вытянутые пропорции до 1:8, до 14 референсов", sizes: NANO_BANANA_SIZES, auto: "ref", maxReferences: 14 }),
  defineModel({ id: "nano-banana-pro", name: "Nano Banana Pro", note: "Старшая Nano Banana: 1K и 2K стоят одинаково, есть 4K, до 10 референсов", sizes: NANO_BANANA_PRO_SIZES, auto: "ref", maxReferences: 10 }),
  defineModel({ id: "nano-banana-2", name: "Nano Banana 2", note: "Gemini 3.1 Flash: дешевле Pro, до 4K и до 14 референсов, есть вытянутые пропорции до 1:8", sizes: NANO_BANANA_SIZES, auto: "ref", maxReferences: 14 }),
  defineModel({ id: "nano-banana-2-lite", name: "Nano Banana 2 Lite", note: "Gemini 3.1 Flash Lite: самая дешёвая Nano Banana, только 1K, до 14 референсов", sizes: { "1K": NANO_BANANA_PRO_SIZES["1K"] }, maxReferences: 14 }),
  defineModel({ id: "nano-banana", name: "Nano Banana", note: "Первая Nano Banana (Gemini 2.5 Flash): около 1K, до 5 референсов", sizes: { "1K": NANO_BANANA_PRO_SIZES["1K"] }, maxReferences: 5 }),
  defineModel({ id: "seedream-5.5", name: "Seedream 5.5", note: "Доступный Seedream: умеет рисовать без фона — для логотипов, наклеек, предметов на вырез. Без 4K, до 10 референсов", sizes: SEEDREAM_SIZES, maxReferences: 10, transparency: true }),
  defineModel({ id: "seedream-5.0-pro", name: "Seedream 5.0 Pro", note: "Сильна в точных правках и сведении референсов, 2K вдвое дороже 1K. Без 4K, до 10 референсов", sizes: SEEDREAM_SIZES, auto: { withoutReferences: [], withReferences: ["1K", "2K"] }, maxReferences: 10 }),
  defineModel({ id: "ideogram-4.6", name: "Ideogram 4.6", note: "Сильна в надписях, точных цветах и узнаваемых персонажах — логотипы, упаковка, плакаты. Умеет рисовать без фона. 1K и 2K по одной цене, до 10 референсов", sizes: MCP_RECRAFT_SIZES, auto: null, maxReferences: 10, transparency: true }),
  defineModel({ id: "bytedance-seedream-5-lite", name: "Seedream 5 Lite", note: "Облегчённый Seedream 5: 2K и 3K по одной цене, до 10 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["2K", "3K"]), maxReferences: 10 }),
  defineModel({ id: "bytedance-seedream-4.5", name: "Seedream 4.5", note: "Предыдущий Seedream: 2K и 4K по одной цене, до 10 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["2K", "4K"]), maxReferences: 10 }),
  defineModel({ id: "bytedance-seedream-4", name: "Seedream 4", note: "Доступный Seedream: 1080p, 2K и 4K по одной низкой цене, до 10 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["1080p", "2K", "4K"]), maxReferences: 10 }),
  defineModel({ id: "flux-3-image", name: "FLUX 3 Image", note: "FLUX третьего поколения: до 4K, широкий выбор пропорций, до 10 референсов", sizes: MCP_WIDE_SIZES, maxReferences: 10 }),
  defineModel({ id: "flux-2-pro", name: "FLUX.2 Pro", note: "Фотореалистичный FLUX второго поколения: 720p, 1080p и 2K, до 10 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["720p", "1080p", "2K"]), maxReferences: 10 }),
  defineModel({ id: "flux-1-kontext", name: "FLUX.1 Kontext Pro", note: "Точечное редактирование и генерация по одному референсу, около 1K", sizes: MCP_KONTEXT_SIZES, maxReferences: 1 }),
  defineModel({ id: "recraft-v4.1", name: "Recraft V4.1", note: "Дизайнерская графика, иллюстрации и макеты: 1K и 2K, без референсов", sizes: MCP_RECRAFT_SIZES, auto: null, maxReferences: 0 }),
  defineModel({ id: "recraft-v4.1-flash", name: "Recraft V4.1 Flash", note: "Быстрый и очень дешёвый Recraft для набросков и дизайна, около 1K", sizes: MCP_RECRAFT_1K_SIZES, auto: null, maxReferences: 0 }),
  defineModel({ id: "recraft-v4.1-pro-vector", name: "Recraft V4.1 Pro Vector", note: "Профессиональная векторная графика и иллюстрации, без 16:9 и референсов", sizes: MCP_RECRAFT_VECTOR_SIZES, auto: null, maxReferences: 0 }),
  defineModel({ id: "recraft-v4", name: "Recraft V4", note: "Дизайнерская модель Recraft V4 с поддержкой референсов, 1K и 2K", sizes: MCP_RECRAFT_SIZES, auto: null, maxReferences: 10 }),
  defineModel({ id: "ideogram-4.5", name: "Ideogram 4.5", note: "Сильна в надписях, плакатах и логотипах: три уровня качества, 1K и 2K по одной цене", qualities: GPT_QUALITIES.slice(0, 3), sizes: MCP_RECRAFT_SIZES, maxReferences: 10 }),
  defineModel({ id: "krea-3", name: "Krea 3", note: "Художественная модель Krea нового поколения: 1K и 2K, до 10 референсов", sizes: MCP_STANDARD_2K_SIZES, maxReferences: 10 }),
  defineModel({ id: "krea-2-large", name: "Krea 2 Large", note: "Старшая Krea 2 с выразительной фотографией и стилями, около 1K", sizes: MCP_KREA_2_SIZES, maxReferences: 10 }),
  defineModel({ id: "krea-2-medium", name: "Krea 2 Medium", note: "Вдвое дешевле Krea 2 Large: быстрые стильные картинки, около 1K", sizes: MCP_KREA_2_SIZES, maxReferences: 10 }),
  defineModel({ id: "muse-image-2", name: "Muse Image 2", note: "Очень дешёвая модель для быстрых иллюстраций и скетчей, около 1K", sizes: MCP_STANDARD_1K_SIZES, maxReferences: 10 }),
  defineModel({ id: "runway-gen4-image", name: "Runway Gen-4 Image", note: "Кинематографичные кадры от Runway: 720p и 1080p, до 3 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["720p", "1080p"]), maxReferences: 3 }),
  defineModel({ id: "wan-2.5-preview-image", name: "Wan 2.5 Image", note: "Картиночная модель Wan: живой свет и сцены, около 1K, до 4 референсов", sizes: pickResolutions(MCP_BASIC_SIZES, ["1K"]), maxReferences: 4 }),
];

/** Соответствие id модели студии → model_id в таблице цен ElevenLabs. */
export const IMAGE_EL_MODELS: Record<ModelId, string> = {
  "gpt-image-2.6-sunburst": "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare": "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst": "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare": "gpt-image-2.5-flare",
  "gpt-image-2": "gpt-image-2",
  "nano-banana-3": "gemini-nano-banana-3",
  "nano-banana-2.1": "gemini-nano-banana-2.1",
  "nano-banana-pro": "gemini-3-pro-image",
  "nano-banana-2": "gemini-3.1-flash-image",
  "nano-banana-2-lite": "gemini-3.1-flash-lite-image",
  "nano-banana": "gemini-2.5-flash-image",
  "seedream-5.5": "bytedance-seedream-5.5",
  "seedream-5.0-pro": "bytedance-seedream-5-pro",
  "ideogram-4.6": "ideogram-4.6",
  "bytedance-seedream-5-lite": "bytedance-seedream-5-lite",
  "bytedance-seedream-4.5": "bytedance-seedream-4.5",
  "bytedance-seedream-4": "bytedance-seedream-4",
  "flux-3-image": "flux-3-image",
  "flux-2-pro": "flux-2-pro",
  "flux-1-kontext": "flux-1-kontext",
  "recraft-v4.1": "recraft-v4.1",
  "recraft-v4.1-flash": "recraft-v4.1-flash",
  "recraft-v4.1-pro-vector": "recraft-v4.1-pro-vector",
  "recraft-v4": "recraft-v4",
  "ideogram-4.5": "ideogram-4.5",
  "krea-3": "krea-3",
  "krea-2-large": "krea-2-large",
  "krea-2-medium": "krea-2-medium",
  "muse-image-2": "muse-image-2",
  "runway-gen4-image": "runway-gen4-image",
  "wan-2.5-preview-image": "wan-2.5-preview-image",
};

export const findModel = (id: string): CatalogModel | undefined => MODELS.find((model) => model.id === id);

/** Таблица цен картинок (в кредитах ElevenLabs) по встроенной или переопределённой таблице ElevenLabs. */
export function imagePriceTable(
  prices: ElevenLabsPriceTable = ELEVENLABS_PRICES,
  models: readonly CatalogModel[] = MODELS,
): PriceTable {
  const entries: Record<string, ModelPrice> = {};
  for (const model of models) {
    const elModel = IMAGE_EL_MODELS[model.id];
    const price = prices.images[elModel];
    if (!price) throw new Error(`В таблице ElevenLabs нет цены для модели ${model.id} (${elModel})`);
    const base: ModelPrice["base"] = {};
    for (const [quality, byRes] of Object.entries(price.credits)) {
      base[quality] = {};
      for (const [res, byAspect] of Object.entries(byRes)) {
        const row: Record<string, number> = {};
        for (const aspect of model.aspects) {
          const credits = byAspect[aspect] ?? byAspect["*"];
          if (credits !== undefined) row[aspect] = credits;
        }
        base[quality]![res] = row;
      }
    }
    entries[model.id] = { base, perReferenceCredits: price.perReferenceCredits };
  }
  return { version: prices.version, models: entries };
}

/** Значения, которые параметр принимает, с подписью рядом, если она отличается: «low («Черновик»), medium («Обычное»)». */
function valuesWithLabels(items: readonly { id: string; label: string }[]): string {
  return items.map((item) => (item.label.toLowerCase() === item.id.toLowerCase() ? item.id : `${item.id} («${item.label}»)`)).join(", ");
}

/** Пустой список — параметры допустимы для модели. */
export function validateParams(input: GenerationParamsInput, models: readonly CatalogModel[] = MODELS): ParamsIssue[] {
  const model = models.find((candidate) => candidate.id === input.modelId);
  if (!model) return [{ path: "modelId", message: "Такой модели нет" }];
  const issues: ParamsIssue[] = [];
  if (input.background !== undefined && (input.background !== "transparent" || !model.transparency)) {
    const message = model.transparency ? "Фон: прозрачный или обычный" : `У ${model.name} нет прозрачного фона`;
    issues.push({ path: "background", message });
  }
  const qualityIds: string[] = model.qualities.map((q) => q.id);
  if (qualityIds.length === 0) {
    if (input.quality !== undefined) issues.push({ path: "quality", message: `У ${model.name} нет выбора качества` });
  } else if (input.quality === undefined || !qualityIds.includes(input.quality)) {
    issues.push({ path: "quality", message: `У ${model.name} качество: ${valuesWithLabels(model.qualities)}` });
  }
  if (!(model.resolutions as string[]).includes(input.resolution)) {
    issues.push({ path: "resolution", message: `У ${model.name} разрешения: ${model.resolutions.join(", ")}` });
  } else {
    const mismatch = qualityResolutionIssue(model, input.quality, input.resolution);
    if (mismatch) issues.push({ path: "resolution", message: mismatch });
  }
  if (input.aspect === AUTO_ASPECT) {
    const allowed = autoResolutions(model, input.referenceCount);
    if (allowed.length === 0 && model.auto && model.auto.withReferences.length > 0) {
      issues.push({ path: "aspect", message: `«Авто» у ${model.name} — только с референсом` });
    } else if (allowed.length === 0) issues.push({ path: "aspect", message: `У ${model.name} нет «Авто»` });
    else if (!(allowed as string[]).includes(input.resolution)) {
      const more = input.referenceCount === 0 && model.auto!.withReferences.length > allowed.length;
      issues.push({ path: "aspect", message: `«Авто» у ${model.name} — только ${allowed.join(", ")}${more ? ", выше — с референсом" : ""}` });
    }
  } else if (!(model.aspects as string[]).includes(input.aspect)) {
    const auto = (autoResolutions(model, input.referenceCount) as string[]).includes(input.resolution) ? [`${AUTO_ASPECT} («Авто»)`] : [];
    issues.push({ path: "aspect", message: `У ${model.name} пропорции: ${[...model.aspects, ...auto].join(", ")}` });
  }
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > model.maxCount) {
    issues.push({ path: "count", message: `Вариантов — от 1 до ${model.maxCount}` });
  }
  if (!Number.isInteger(input.referenceCount) || input.referenceCount < 0 || input.referenceCount > model.maxReferences) {
    issues.push({ path: "referenceCount", message: `${model.name} принимает до ${model.maxReferences} референсов` });
  }
  return issues;
}

/** Точный размер; у «Авто» его нет — null. */
export function sizeOf(modelId: string, resolution: string, aspect: string): Size | null {
  if (aspect === AUTO_ASPECT) return null;
  const model = findModel(modelId);
  const size = model?.sizes[resolution as Resolution]?.[aspect as Aspect];
  if (!size) throw new Error(`Нет размера: ${modelId} ${resolution} ${aspect}`);
  return size;
}

/** Модели и цены, как их видит клиент; по умолчанию — все 31 модель ElevenLabs MCP и встроенная таблица цен. */
export type CatalogSource = { models: readonly CatalogModel[]; priceTable: PriceTable };

export function publicCatalog(markup: number, source?: CatalogSource): PublicCatalog {
  const resolved = source ?? { models: MODELS, priceTable: imagePriceTable() };
  return {
    priceVersion: resolved.priceTable.version,
    markup,
    models: [...resolved.models],
    priceTable: resolved.priceTable,
  };
}
