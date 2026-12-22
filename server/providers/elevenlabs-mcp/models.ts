// Параметры моделей ElevenLabs MCP.
// Лишние поля API отклоняет (422), поэтому адаптер сужает запрос до этой таблицы.

const GPT_ASPECTS = ["1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "1:2", "2:1", "9:16", "16:9", "21:9", "1:3", "3:1"];
const GEMINI_ASPECTS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const GEMINI_WIDE_ASPECTS = [...GEMINI_ASPECTS, "1:4", "4:1", "1:8", "8:1"];
const SEEDREAM_ASPECTS = ["1:1", "3:4", "4:3", "16:9", "9:16"];
const IDEOGRAM_ASPECTS = ["2:1", "16:10", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16", "10:16", "1:2"];
const FLUX_3_ASPECTS = ["21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2"];
const FLUX_KONTEXT_ASPECTS = ["21:9", "16:9", "4:3", "3:2", "1:1", "2:3", "3:4", "9:16", "9:21"];
const RECRAFT_ASPECTS = ["2:1", "16:9", "3:2", "14:10", "4:3", "5:4", "1:1", "4:5", "3:4", "10:14", "2:3", "6:10", "9:16", "1:2"];
const RECRAFT_VECTOR_ASPECTS = ["2:1", "3:2", "14:10", "4:3", "5:4", "1:1", "4:5", "3:4", "10:14", "2:3", "6:10", "1:2"];
const KREA_2_ASPECTS = ["2.35:1", "16:9", "3:2", "4:3", "1:1", "4:5", "2:3", "9:16"];

export type ElevenLabsImageModel = {
  elModel: string;
  resolutions: string[] | null;
  aspects: string[];
  maxReferences: number;
  qualities?: string[];
  background?: true;
  imagePort?: string;
};

const R124 = ["1K", "2K", "4K"];
const R12 = ["1K", "2K"];
const img = (
  elModel: string,
  resolutions: string[] | null,
  aspects: string[],
  maxReferences: number,
  extra?: Partial<ElevenLabsImageModel>,
): ElevenLabsImageModel => ({ elModel, resolutions, aspects, maxReferences, ...extra });

const GPT_25: Omit<ElevenLabsImageModel, "elModel"> = {
  resolutions: R124,
  aspects: GPT_ASPECTS,
  maxReferences: 10,
  qualities: ["low", "medium", "high", "max"],
  background: true,
};

export const ELEVENLABS_MCP_IMAGE_MODELS: Record<string, ElevenLabsImageModel> = {
  "gpt-image-2.6-sunburst": { elModel: "gpt-image-2.6-sunburst", ...GPT_25 },
  "gpt-image-2.6-flare": { elModel: "gpt-image-2.6-flare", ...GPT_25 },
  "gpt-image-2.5-sunburst": { elModel: "gpt-image-2.5-sunburst", ...GPT_25 },
  "gpt-image-2.5-flare": { elModel: "gpt-image-2.5-flare", ...GPT_25 },
  "gpt-image-2": img("gpt-image-2", R124, GPT_ASPECTS, 10, { qualities: ["low", "medium", "high"] }),
  "nano-banana-pro": img("gemini-3-pro-image", R124, GEMINI_ASPECTS, 10),
  "nano-banana-2": img("gemini-3.1-flash-image", R124, GEMINI_WIDE_ASPECTS, 14),
  "nano-banana-2-lite": img("gemini-3.1-flash-lite-image", ["1K"], GEMINI_ASPECTS, 14),
  "nano-banana": img("gemini-2.5-flash-image", null, GEMINI_ASPECTS, 5),
  "seedream-5.0-pro": img("bytedance-seedream-5-pro", R12, SEEDREAM_ASPECTS, 10),
  "seedream-5.5": img("bytedance-seedream-5.5", R12, SEEDREAM_ASPECTS, 10, { background: true }),
  "nano-banana-3": img("gemini-nano-banana-3", R124, GEMINI_WIDE_ASPECTS, 14, { background: true }),
  "nano-banana-2.1": img("gemini-nano-banana-2.1", R124, GEMINI_WIDE_ASPECTS, 14),
  "ideogram-4.6": img("ideogram-4.6", R12, IDEOGRAM_ASPECTS, 10, { background: true }),
  "bytedance-seedream-5-lite": img("bytedance-seedream-5-lite", ["2K", "3K"], SEEDREAM_ASPECTS, 10),
  "bytedance-seedream-4.5": img("bytedance-seedream-4.5", ["2K", "4K"], SEEDREAM_ASPECTS, 10),
  "bytedance-seedream-4": img("bytedance-seedream-4", ["1080p", "2K", "4K"], SEEDREAM_ASPECTS, 10),
  "flux-3-image": img("flux-3-image", R124, FLUX_3_ASPECTS, 10),
  "flux-2-pro": img("flux-2-pro", ["720p", "1080p", "2K"], SEEDREAM_ASPECTS, 10),
  "flux-1-kontext": img("flux-1-kontext", null, FLUX_KONTEXT_ASPECTS, 1, { imagePort: "image" }),
  "recraft-v4.1": img("recraft-v4.1", R12, RECRAFT_ASPECTS, 0),
  "recraft-v4.1-flash": img("recraft-v4.1-flash", null, RECRAFT_ASPECTS, 0),
  "recraft-v4.1-pro-vector": img("recraft-v4.1-pro-vector", null, RECRAFT_VECTOR_ASPECTS, 0),
  "recraft-v4": img("recraft-v4", R12, RECRAFT_ASPECTS, 10),
  "ideogram-4.5": img("ideogram-4.5", R12, IDEOGRAM_ASPECTS, 10, { qualities: ["low", "medium", "high"] }),
  "krea-3": img("krea-3", R12, GEMINI_ASPECTS, 10),
  "krea-2-large": img("krea-2-large", null, KREA_2_ASPECTS, 10),
  "krea-2-medium": img("krea-2-medium", null, KREA_2_ASPECTS, 10),
  "muse-image-2": img("muse-image-2", null, GEMINI_ASPECTS, 10),
  "runway-gen4-image": img("runway-gen4-image", ["720p", "1080p"], SEEDREAM_ASPECTS, 3, { imagePort: "reference_images" }),
  "wan-2.5-preview-image": img("wan-2.5-preview-image", null, SEEDREAM_ASPECTS, 4),
};

export type ElevenLabsVideoModel = {
  elModel: string;
  resolutions: Record<string, string>;
  aspects: string[];
  durations: { values: number[] } | { min: number; max: number };
  references: { max: number; form: "veo-subject" | "plain" };
  clips: boolean;
  frames?: number;
  framesExclusive: true;
  audioParam?: string;
  autoAspect?: true;
  noAspectParam?: true;
  noResolutionParam?: true;
  imagePort?: string;
  videoPort?: string;
  audioPort?: string;
};

export const VEO_REFERENCE_DURATION = 8;

const resMap = (...items: (string | [string, string])[]): Record<string, string> =>
  Object.fromEntries(items.map((x) => (Array.isArray(x) ? x : [x, x])));
const range = (min: number, max: number) => ({ min, max });
const vals = (...values: number[]) => ({ values });

const A_16_9 = ["16:9", "9:16"];
const A_KLING = ["16:9", "9:16", "1:1"];
const A_WIDE = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const SEEDANCE_ASPECTS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const FLUX_VIDEO_ASPECTS = ["21:9", "2:1", "16:9", "4:3", "1:1", "3:4", "9:16"];

const VEO: Omit<ElevenLabsVideoModel, "elModel"> = {
  resolutions: resMap("720p", "1080p", "4K"),
  aspects: A_16_9,
  durations: vals(4, 6, 8),
  references: { max: 3, form: "veo-subject" },
  clips: false,
  framesExclusive: true,
  audioParam: "generate_audio",
};
const SEEDANCE = (
  elModel: string,
  resolutions: Record<string, string>,
  maxDur: number,
  maxRef: number,
): ElevenLabsVideoModel => ({
  elModel,
  aspects: SEEDANCE_ASPECTS,
  clips: true,
  framesExclusive: true,
  audioParam: "generate_audio",
  autoAspect: true,
  resolutions,
  durations: range(4, maxDur),
  references: { max: maxRef, form: "plain" },
});
const vid = (
  elModel: string,
  resolutions: Record<string, string>,
  aspects: string[],
  durations: ElevenLabsVideoModel["durations"],
  maxRef: number,
  clips: boolean,
  frames: number,
  extra?: Partial<ElevenLabsVideoModel>,
): ElevenLabsVideoModel => ({
  elModel,
  resolutions,
  aspects,
  durations,
  references: { max: maxRef, form: "plain" },
  clips,
  frames,
  framesExclusive: true,
  ...extra,
});

const R_SEED_FULL = resMap("480p", "720p", "1080p", ["4K", "4k"]);
const R_480_720 = resMap("480p", "720p");
const R_480_1080 = resMap("480p", "720p", "1080p");
const R_720_1080 = resMap("720p", "1080p");
const R_OMNI = resMap("360p", "720p", "1080p", ["4K", "4k"]);
const R_1080_4K = resMap("1080p", "4K");
const R_1080 = resMap("1080p");
const R_LTX = resMap("1080p", "2K", "4K");

export const ELEVENLABS_MCP_VIDEO_MODELS: Record<string, ElevenLabsVideoModel> = {
  "veo-3.1": { elModel: "veo-3.1-generate-001", ...VEO },
  "veo-3.1-fast": { elModel: "veo-3.1-fast-generate-001", ...VEO },
  "seedance-2.5": SEEDANCE("bytedance-seedance-v2.5", R_SEED_FULL, 30, 30),
  "seedance-2.0": SEEDANCE("bytedance-seedance-v2", R_SEED_FULL, 15, 9),
  "seedance-2.0-fast": SEEDANCE("bytedance-seedance-v2-fast", R_480_1080, 15, 9),
  "seedance-2.0-mini": SEEDANCE("bytedance-seedance-v2-mini", R_480_720, 15, 9),
  "seedance-2.6": SEEDANCE("bytedance-seedance-v2.6", resMap("720p", "1080p", ["4K", "4k"]), 30, 30),
  "seedance-2.6-flash": SEEDANCE("bytedance-seedance-v2.6-flash", R_720_1080, 30, 30),
  "seedance-2.5-flash": SEEDANCE("bytedance-seedance-v2.5-flash", R_480_720, 30, 30),
  "seedance-1.0-pro": vid("bytedance-seedance-v1-pro", R_480_1080, SEEDANCE_ASPECTS, range(3, 12), 0, false, 2),
  "gemini-omni-1.2-flash": vid("gemini-omni-1.2-flash", R_OMNI, A_16_9, range(3, 15), 7, true, 2, { imagePort: "images" }),
  "gemini-omni-flash-1.1": vid("gemini-omni-1.1-flash", R_OMNI, A_16_9, range(3, 10), 7, true, 2, { imagePort: "images" }),
  "gemini-omni-flash": vid("gemini-omni-flash", resMap("720p"), A_16_9, range(3, 10), 7, true, 0, { noResolutionParam: true, imagePort: "images" }),
  "kling-4.5-preview": vid("kling-4.5-preview", resMap("480p", "1080p"), A_WIDE, range(3, 45), 0, false, 2, { autoAspect: true }),
  "kling-4.0": vid("kling-4", R_720_1080, ["16:9", "9:16", "1:1", "21:9"], range(3, 30), 10, true, 2, { autoAspect: true }),
  "kling-3.0-pro": vid("kling-3-pro", R_1080_4K, A_KLING, range(3, 15), 0, false, 2, { audioParam: "generate_audio" }),
  "kling-o3-pro": vid("kling-o3-pro", R_1080_4K, A_KLING, range(3, 15), 7, true, 2, { audioParam: "generate_audio", autoAspect: true, videoPort: "video" }),
  "kling-omni-video": vid("kling-omni-video", R_1080, A_KLING, vals(5, 10), 7, true, 2, { audioParam: "keep_audio", autoAspect: true, noResolutionParam: true, videoPort: "video" }),
  "kling-2.6-pro": vid("kling-2.6-pro", R_1080, A_KLING, vals(5, 10), 0, false, 2, { audioParam: "generate_audio", noResolutionParam: true }),
  "kling-2.5-turbo": vid("kling-2.5-turbo", R_1080, A_KLING, vals(5, 10), 0, false, 2, { noResolutionParam: true }),
  "veo-3.1-lite": vid("veo-3.1-lite-generate-001", R_720_1080, A_16_9, vals(4, 6, 8), 0, false, 2, { audioParam: "generate_audio" }),
  "flux-3-video": vid("flux-3-video", R_720_1080, FLUX_VIDEO_ASPECTS, range(5, 20), 0, true, 2, { audioParam: "generate_audio", autoAspect: true, videoPort: "source_video" }),
  "flux-3-max-video": vid("flux-3-max-video", R_720_1080, FLUX_VIDEO_ASPECTS, range(5, 20), 0, false, 2, { audioParam: "generate_audio", autoAspect: true }),
  "minimax-h3": vid("minimax-h3", resMap("480p", "768p", "2K", "4K"), SEEDANCE_ASPECTS, range(5, 15), 9, true, 2),
  "minimax-h3-max": vid("minimax-h3-max", resMap("480p", "768p"), SEEDANCE_ASPECTS, range(5, 15), 9, true, 2),
  "happywan": vid("happy-wan", R_480_1080, SEEDANCE_ASPECTS, range(2, 45), 50, true, 2, { audioParam: "generate_audio", autoAspect: true }),
  // Wan 2.6: 480p без start_frame падает на стороне ElevenLabs — даём только 720p и 1080p.
  "wan-2.6": vid("wan-2.6", R_720_1080, ["16:9", "9:16", "1:1", "4:3", "3:4"], vals(5, 10, 15), 0, true, 1, { audioPort: "audio" }),
  "wan-2.5": vid("wan-2.5-preview-video", R_480_1080, A_KLING, vals(5, 10), 0, false, 1, { audioPort: "audio" }),
  "ltx-2": vid("ltx-v2", R_LTX, ["16:9"], vals(6, 8, 10), 0, false, 1, { audioParam: "generate_audio", noAspectParam: true }),
  "ltx-2-fast": vid("ltx-v2-fast", R_LTX, ["16:9"], vals(6, 8, 10, 12, 14, 16, 18, 20), 0, false, 1, { audioParam: "generate_audio", noAspectParam: true }),
  "runway-gen4.5": vid("runway-gen4-5", resMap("720p"), A_WIDE, vals(5, 8, 10), 0, false, 1),
};
