// Цены ElevenLabs в его кредитах — единственный источник цен; админ правит её поверх (server/service-settings).
import { STUDIO_CREDITS_PER_EL_CREDIT, studioCreditsOf } from "./price-calc.ts";

export { STUDIO_CREDITS_PER_EL_CREDIT, studioCreditsOf };

/** Кредиты ElevenLabs за картинку: качество (у моделей без выбора — "standard") → разрешение → пропорция; «*» — любая. */
export type ElevenLabsImagePrice = {
  credits: Record<string, Record<string, Record<string, number>>>;
  /** За каждую картинку-референс. */
  perReferenceCredits: number;
};

/** Кредиты ElevenLabs за секунду видео; sound null — звук на цену не влияет. */
export type ElevenLabsVideoRate = { resolution: string; sound: boolean | null; creditsPerSecond: number };

export type ElevenLabsPriceTable = {
  /** Меняется при любой правке чисел: по ней студия узнаёт, что цена стала другой. */
  version: string;
  /** Ключ — модель ElevenLabs (model_id). */
  images: Record<string, ElevenLabsImagePrice>;
  videos: Record<string, ElevenLabsVideoRate[]>;
};

const byRes = (map: Record<string, number>): Record<string, Record<string, number>> =>
  Object.fromEntries(Object.entries(map).map(([res, c]) => [res, { "*": c }]));

const stdImg = (res: Record<string, number>, perReferenceCredits = Object.values(res)[0]!): ElevenLabsImagePrice => ({
  credits: { standard: byRes(res) },
  perReferenceCredits,
});

const qualImg = (qualities: Record<string, Record<string, number>>, perReferenceCredits: number): ElevenLabsImagePrice => ({
  credits: Object.fromEntries(Object.entries(qualities).map(([q, res]) => [q, byRes(res)])),
  perReferenceCredits,
});

type VideoRateRow = [string, number] | [string, boolean | null, number];
const vid = (rows: VideoRateRow[]): ElevenLabsVideoRate[] =>
  rows.map((row) =>
    row.length === 2
      ? { resolution: row[0], sound: null, creditsPerSecond: row[1] }
      : { resolution: row[0], sound: row[1], creditsPerSecond: row[2] },
  );

const GPT_25_IMG = qualImg({ low: { "1K": 54, "2K": 90, "4K": 138 }, medium: { "1K": 98, "2K": 206, "4K": 324 }, high: { "1K": 337, "2K": 667, "4K": 1113 }, max: { "1K": 1295, "2K": 2720, "4K": 4274 } }, 75);
const GPT_26_IMG = qualImg({ low: { "1K": 168, "2K": 322, "4K": 522 }, medium: { "1K": 282, "2K": 593, "4K": 931 }, high: { "1K": 338, "2K": 667, "4K": 1116 }, max: { "1K": 1295, "2K": 2720, "4K": 4274 } }, 168);
const NANO_BANANA_IMG = stdImg({ "1K": 204, "2K": 306, "4K": 688 });
const RECRAFT_V4_IMG = stdImg({ "1K": 243, "2K": 1515 });
const FLUX_3_VID = vid([["720p", 1031], ["1080p", 1758]]);

export const ELEVENLABS_PRICES: ElevenLabsPriceTable = {
  version: "el-2026-12-22.2",
  images: {
    "gpt-image-2": qualImg({ low: { "1K": 48, "2K": 81, "4K": 124 }, medium: { "1K": 327, "2K": 647, "4K": 1300 }, high: { "1K": 1285, "2K": 2592, "4K": 5200 } }, 75),
    "gpt-image-2.5-flare": GPT_25_IMG,
    "gpt-image-2.5-sunburst": GPT_25_IMG,
    "gpt-image-2.6-flare": GPT_26_IMG,
    "gpt-image-2.6-sunburst": GPT_26_IMG,
    "gemini-3-pro-image": stdImg({ "1K": 1218, "2K": 1218, "4K": 1818 }),
    "gemini-3.1-flash-image": stdImg({ "1K": 406, "2K": 612, "4K": 915 }),
    "gemini-3.1-flash-lite-image": stdImg({ "1K": 206 }),
    "gemini-2.5-flash-image": stdImg({ "1K": 251 }),
    "gemini-nano-banana-3": NANO_BANANA_IMG,
    "gemini-nano-banana-2.1": NANO_BANANA_IMG,
    "bytedance-seedream-5.5": stdImg({ "1K": 122, "2K": 164 }),
    "bytedance-seedream-5-pro": stdImg({ "1K": 410, "2K": 819 }),
    "bytedance-seedream-5-lite": stdImg({ "2K": 213, "3K": 213 }),
    "bytedance-seedream-4.5": stdImg({ "2K": 243, "4K": 243 }),
    "bytedance-seedream-4": stdImg({ "1080p": 152, "2K": 152, "4K": 152 }),
    "ideogram-4.6": stdImg({ "1K": 364, "2K": 364 }),
    "ideogram-4.5": qualImg({ low: { "1K": 182, "2K": 182 }, medium: { "1K": 364, "2K": 364 }, high: { "1K": 1334, "2K": 1334 } }, 182),
    "flux-3-image": stdImg({ "1K": 291, "2K": 1455, "4K": 4655 }),
    "flux-2-pro": stdImg({ "720p": 182, "1080p": 273, "2K": 455 }),
    "flux-1-kontext": stdImg({ "1K": 243 }),
    "recraft-v4.1": RECRAFT_V4_IMG,
    "recraft-v4.1-flash": stdImg({ "1K": 49 }),
    "recraft-v4.1-pro-vector": stdImg({ "1K": 2121 }),
    "recraft-v4": RECRAFT_V4_IMG,
    "krea-3": stdImg({ "1K": 151, "2K": 604 }),
    "krea-2-large": stdImg({ "1K": 364 }),
    "krea-2-medium": stdImg({ "1K": 182 }),
    "muse-image-2": stdImg({ "1K": 61 }),
    "runway-gen4-image": stdImg({ "720p": 303, "1080p": 485 }),
    "wan-2.5-preview-image": stdImg({ "1K": 303 }),
  },
  videos: {
    "veo-3.1-fast-generate-001": vid([["720p", false, 606], ["720p", true, 909], ["1080p", false, 606], ["1080p", true, 909], ["4K", false, 1818], ["4K", true, 2121]]),
    "veo-3.1-generate-001": vid([["720p", false, 1212], ["720p", true, 2424], ["1080p", false, 1212], ["1080p", true, 2424], ["4K", false, 2424], ["4K", true, 3636]]),
    "veo-3.1-lite-generate-001": vid([["720p", false, 182], ["720p", true, 303], ["1080p", false, 303], ["1080p", true, 485]]),
    "bytedance-seedance-v2.6": vid([["720p", 3064], ["1080p", 7540], ["4K", 12253]]),
    "bytedance-seedance-v2.6-flash": vid([["720p", 1231], ["1080p", 2475]]),
    "bytedance-seedance-v2.5": vid([["480p", 1303], ["720p", 2801], ["1080p", 6266], ["4K", 11075]]),
    "bytedance-seedance-v2.5-flash": vid([["480p", 853], ["720p", 1833]]),
    "bytedance-seedance-v2": vid([["480p", 853], ["720p", 1833], ["1080p", 4124], ["4K", 9425]]),
    "bytedance-seedance-v2-fast": vid([["480p", 682], ["720p", 1467], ["1080p", 1467]]),
    "bytedance-seedance-v2-mini": vid([["480p", 427], ["720p", 917]]),
    "bytedance-seedance-v1-pro": vid([["480p", 148], ["720p", 313], ["1080p", 742]]),
    "gemini-omni-1.2-flash": vid([["360p", 147], ["720p", 431], ["1080p", 646], ["4K", 1292]]),
    "gemini-omni-1.1-flash": vid([["360p", 210], ["720p", 615], ["1080p", 923], ["4K", 1845]]),
    "gemini-omni-flash": vid([["720p", 615]]),
    "kling-4.5-preview": vid([["480p", 297], ["1080p", 1194]]),
    "kling-4": vid([["720p", 952], ["1080p", 1425]]),
    "kling-3-pro": vid([["1080p", false, 679], ["1080p", true, 1019], ["4K", 2546]]),
    "kling-o3-pro": vid([["1080p", false, 679], ["1080p", true, 849], ["4K", 2546]]),
    "kling-omni-video": vid([["1080p", 679]]),
    "kling-2.6-pro": vid([["1080p", false, 425], ["1080p", true, 849]]),
    "kling-2.5-turbo": vid([["1080p", 425]]),
    "flux-3-video": FLUX_3_VID,
    "flux-3-max-video": FLUX_3_VID,
    "minimax-h3": vid([["480p", 303], ["768p", 364], ["2K", 788], ["4K", 970]]),
    "minimax-h3-max": vid([["480p", 303], ["768p", 485]]),
    "happy-wan": vid([["480p", 303], ["720p", 606], ["1080p", 1212]]),
    "wan-2.6": vid([["720p", 606], ["1080p", 909]]),
    "wan-2.5-preview-video": vid([["480p", 303], ["720p", 606], ["1080p", 909]]),
    "ltx-v2": vid([["1080p", 364], ["2K", 728], ["4K", 1455]]),
    "ltx-v2-fast": vid([["1080p", 243], ["2K", 485], ["4K", 970]]),
    "runway-gen4-5": vid([["720p", 728]]),
  },
};

/** Правки админа поверх таблицы: модель целиком заменяет свою строку (server/service-settings). */
export type ElevenLabsPriceOverrides = {
  images?: Record<string, ElevenLabsImagePrice>;
  videos?: Record<string, ElevenLabsVideoRate[]>;
};

/** Короткий отпечаток строки — версия цены меняется вместе с правками (без node:crypto: модуль общий с клиентом). */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/** Таблица с правками. Без правок — та же таблица (тот же объект). */
export function withElevenLabsOverrides(base: ElevenLabsPriceTable, overrides: ElevenLabsPriceOverrides): ElevenLabsPriceTable {
  const images = overrides.images ?? {};
  const videos = overrides.videos ?? {};
  if (Object.keys(images).length === 0 && Object.keys(videos).length === 0) return base;
  return {
    version: `${base.version}+o${fingerprint(JSON.stringify({ images, videos }))}`,
    images: { ...base.images, ...images },
    videos: { ...base.videos, ...videos },
  };
}
