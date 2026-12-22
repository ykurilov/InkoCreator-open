// Каталог 31 видеомодели ElevenLabs MCP. Цены — напрямую из ELEVENLABS_PRICES.
import { ELEVENLABS_PRICES, type ElevenLabsPriceTable } from "./elevenlabs-prices.ts";
import { videoPriceVersion, type VideoPricing } from "./video-pricing.ts";
import type { VideoAudioLimits, VideoClipLimits, VideoImageLimits, VideoMode, VideoModel, VideoSize, VideoSound } from "./video-types.ts";

const VIDEO_SIZES: Record<string, Record<string, [number, number]>> = {
  "360p": { "16:9": [640, 360], "9:16": [360, 640] },
  "480p": { "16:9": [854, 480], "9:16": [480, 854], "1:1": [480, 480], "4:3": [640, 480], "3:4": [480, 640], "21:9": [1120, 480] },
  "720p": { "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [720, 720], "4:3": [960, 720], "3:4": [720, 960], "21:9": [1680, 720], "2:1": [1440, 720] },
  "768p": { "16:9": [1366, 768], "9:16": [768, 1366], "1:1": [768, 768], "4:3": [1024, 768], "3:4": [768, 1024], "21:9": [1792, 768] },
  "1080p": { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080], "4:3": [1440, 1080], "3:4": [1080, 1440], "21:9": [2520, 1080], "2:1": [2160, 1080] },
  "2K": { "16:9": [2560, 1440], "9:16": [1440, 2560], "1:1": [1920, 1920], "4:3": [2048, 1536], "3:4": [1536, 2048], "21:9": [3360, 1440] },
  "4K": { "16:9": [3840, 2160], "9:16": [2160, 3840], "1:1": [2160, 2160], "4:3": [2880, 2160], "3:4": [2160, 2880], "21:9": [5040, 2160] },
};

const A_16_9 = ["16:9", "9:16"];
const A_KLING = ["16:9", "9:16", "1:1"];
const A_WIDE = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const A_SEEDANCE = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const A_FLUX = ["21:9", "2:1", "16:9", "4:3", "1:1", "3:4", "9:16"];
const A_WAN_26 = ["16:9", "9:16", "1:1", "4:3", "3:4"];
const A_KLING_4 = ["16:9", "9:16", "1:1", "21:9"];
const A_LTX = ["16:9"];

const ALWAYS_SOUND: VideoSound = { kind: "always" };
const NO_SOUND: VideoSound = { kind: "none" };
const SOUND_ON: VideoSound = { kind: "toggle", path: "generate_audio", default: true };
const SOUND_OFF: VideoSound = { kind: "toggle", path: "generate_audio", default: false };
const SOUND_KEEP: VideoSound = { kind: "toggle", path: "keep_audio", default: true };

const range = (min: number, max: number) => ({ min, max });
const vals = (...values: number[]) => ({ values });
const vlim = (patch: Partial<VideoClipLimits> & Pick<VideoClipLimits, "max" | "minSide">): VideoClipLimits => ({
  withFrames: false,
  paired: false,
  durationFromVideo: false,
  soundAllowed: true,
  noSize: false,
  ...patch,
});

const modeOf = (id: string): VideoMode => {
  const parts = id.split("+");
  const frames: ("first" | "last")[] = parts.includes("first-last-frames") ? ["first", "last"] : parts.includes("first-frame") ? ["first"] : [];
  return {
    id,
    frames,
    references: parts.includes("reference-images"),
    videos: parts.includes("reference-videos"),
    audios: parts.includes("reference-audios"),
  };
};

function buildModes(frames: 0 | 1 | 2, references: boolean, videos: boolean, audios: boolean): VideoMode[] {
  const ids = ["text"];
  if (references) ids.push("reference-images");
  if (frames >= 1) ids.push("first-frame");
  if (frames >= 2) ids.push("first-last-frames");
  if (videos) ids.push("reference-videos");
  if (audios) ids.push("reference-audios");
  if (references && videos) ids.push("reference-images+reference-videos");
  if (references && audios) ids.push("reference-images+reference-audios");
  if (videos && audios) ids.push("reference-videos+reference-audios");
  if (references && videos && audios) ids.push("reference-images+reference-videos+reference-audios");
  return ids.map(modeOf);
}

type ResSpec = string | [string, string];
const buildResolutions = (specs: ResSpec[], aspects: string[]): VideoModel["resolutions"] =>
  specs.map((spec) => {
    const [id, value] = Array.isArray(spec) ? spec : [spec, undefined];
    const table = VIDEO_SIZES[id] ?? VIDEO_SIZES["1080p"]!;
    const sizes: VideoSize[] = aspects.map((aspect) => {
      const [width, height] = table[aspect] ?? [1920, 1080];
      return { width, height, aspect };
    });
    return value ? { id, value, sizes } : { id, sizes };
  });

const IMG_ANY: VideoImageLimits = { minSide: 0 };
const IMG_SEEDANCE_25: VideoImageLimits = { minSide: 300, maxSide: 6000, minRatio: 0.4, maxRatio: 2.5, maxBytes: 31_457_280 };
const IMG_OMNI: VideoImageLimits = { minSide: 0, maxSide: 4096, maxBytes: 5_242_880 };
const IMG_KLING_4: VideoImageLimits = { minSide: 300, minRatio: 0.4, maxRatio: 2.5, maxBytes: 31_457_280 };
const IMG_KLING_3: VideoImageLimits = { minSide: 300, minRatio: 0.4, maxRatio: 2.5 };
const IMG_HAPPYWAN: VideoImageLimits = { minSide: 240, maxSide: 8000, minRatio: 0.125, maxRatio: 8, maxBytes: 31_457_280 };
const IMG_WAN: VideoImageLimits = { minSide: 240, minRatio: 0.125, maxRatio: 8, maxBytes: 20_971_520 };
const IMG_MINIMAX: VideoImageLimits = { minSide: 256, maxSide: 5760, minRatio: 0.4, maxRatio: 2.5, maxBytes: 31_457_280 };

const CLIP_SEEDANCE_25 = vlim({
  max: 10, minSide: 300, maxSide: 6000, minRatio: 0.4, maxRatio: 2.5, minArea: 409_600,
  maxBytes: 209_715_200, durationMs: { min: 2000, max: 30_000 }, totalDurationMs: 30_000,
});
const CLIP_SEEDANCE_20 = vlim({
  max: 3, minSide: 300, maxSide: 6000, minRatio: 0.4, maxRatio: 2.5, minArea: 409_600,
});
const CLIP_OMNI = vlim({ max: 3, minSide: 0, durationMs: { max: 30_000 } });
const CLIP_KLING_4 = vlim({
  max: 5, minSide: 700, maxSide: 4553, maxArea: 8_294_400, minFps: 24, maxFps: 60,
  durationMs: { min: 3000, max: 30_000 }, totalDurationMs: 30_000, maxBytes: 314_572_800,
  minRatio: 0.4, maxRatio: 2.5, files: 15,
});
const CLIP_HAPPYWAN = vlim({
  max: 10, minSide: 240, maxSide: 4096, minRatio: 0.125, maxRatio: 8, minFps: 24, maxFps: 60,
  maxBytes: 104_857_600, durationMs: { min: 2000, max: 45_000 }, totalDurationMs: 45_000,
});
const CLIP_WAN_26 = vlim({
  max: 5, minSide: 240, minRatio: 0.125, maxRatio: 8, maxBytes: 104_857_600,
  durationMs: { min: 1000, max: 15_000 }, totalDurationMs: 15_000, outputPlusVideosMaxS: 30,
});
const CLIP_MINIMAX = vlim({
  max: 3, minSide: 256, maxSide: 5760, minRatio: 0.4, maxRatio: 2.5, minFps: 23.976, maxFps: 60,
  durationMs: { min: 2000, max: 15_000 }, totalDurationMs: 15_000, maxBytes: 52_428_800, totalBytes: 67_108_864, files: 12,
});
const AUDIO_WAN_26: VideoAudioLimits = { max: 5, maxBytes: 15_728_640, durationMs: { min: 1000, max: 15_000 }, totalDurationMs: 15_000 };

const VEO_DURATION_RULES: VideoModel["durationRules"] = [{ whenInputs: ["references"], values: [8] }];

const R_SEED_FULL: ResSpec[] = ["480p", "720p", "1080p", ["4K", "4k"]];
const R_480_720: ResSpec[] = ["480p", "720p"];
const R_480_1080: ResSpec[] = ["480p", "720p", "1080p"];
const R_720_1080: ResSpec[] = ["720p", "1080p"];
const R_OMNI: ResSpec[] = ["360p", "720p", "1080p", ["4K", "4k"]];
const R_1080_4K: ResSpec[] = ["1080p", "4K"];
const R_LTX: ResSpec[] = ["1080p", "2K", "4K"];

type VideoSpec = {
  id: string;
  elModel: string;
  name: string;
  note: string;
  resolutions: ResSpec[];
  aspects: string[];
  duration: VideoModel["duration"];
  durationRules?: VideoModel["durationRules"];
  sound: VideoSound;
  promptRequired: boolean;
  frames: 0 | 1 | 2;
  references: number;
  total?: number;
  image: VideoImageLimits;
  videos?: VideoClipLimits;
  audios?: VideoAudioLimits;
};

// Порядок — флагманы, затем середина по цене, затем дешёвые и узкие (все 31 модель ElevenLabs MCP).
const VIDEO_SPECS: VideoSpec[] = [
  {
    id: "seedance-2.6", elModel: "bytedance-seedance-v2.6", name: "Seedance 2.6",
    note: "Флагман Seedance: до 4K и 30 с, звук и референсы",
    resolutions: ["720p", "1080p", ["4K", "4k"]], aspects: A_SEEDANCE, duration: range(4, 30),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 30, image: IMG_SEEDANCE_25, videos: CLIP_SEEDANCE_25,
  },
  {
    id: "kling-4.5-preview", elModel: "kling-4.5-preview", name: "Kling 4.5 Preview",
    note: "Новый Kling: до 45 с, первый и последний кадр, звук всегда",
    resolutions: ["480p", "1080p"], aspects: A_WIDE, duration: range(3, 45),
    sound: ALWAYS_SOUND, promptRequired: false, frames: 2, references: 0, image: IMG_KLING_4,
  },
  {
    id: "kling-4.0", elModel: "kling-4", name: "Kling 4.0",
    note: "Флагман Kling: до 30 с, референсы картинок и видео, звук всегда",
    resolutions: R_720_1080, aspects: A_KLING_4, duration: range(3, 30),
    sound: ALWAYS_SOUND, promptRequired: false, frames: 2, references: 10, total: 10, image: IMG_KLING_4, videos: CLIP_KLING_4,
  },
  {
    id: "seedance-2.5", elModel: "bytedance-seedance-v2.5", name: "Seedance 2.5",
    note: "Seedance до 4K, до 30 с и до 30 референсов",
    resolutions: R_SEED_FULL, aspects: A_SEEDANCE, duration: range(4, 30),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 30, image: IMG_SEEDANCE_25, videos: CLIP_SEEDANCE_25,
  },
  {
    id: "gemini-omni-1.2-flash", elModel: "gemini-omni-1.2-flash", name: "Gemini Omni Flash 1.2",
    note: "Новое поколение Google Omni: дешевле 1.1, до 4K и 15 с, звук всегда",
    resolutions: R_OMNI, aspects: A_16_9, duration: range(3, 15),
    sound: ALWAYS_SOUND, promptRequired: true, frames: 2, references: 7, image: IMG_OMNI, videos: CLIP_OMNI,
  },
  {
    id: "veo-3.1", elModel: "veo-3.1-generate-001", name: "Veo 3.1",
    note: "Флагман Google: лучше Fast, звук, до 4K",
    resolutions: ["720p", "1080p", "4K"], aspects: A_16_9, duration: vals(4, 6, 8), durationRules: VEO_DURATION_RULES,
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 3, image: IMG_ANY,
  },
  {
    id: "veo-3.1-fast", elModel: "veo-3.1-fast-generate-001", name: "Veo 3.1 Fast",
    note: "Звук от Google, до 4K",
    resolutions: ["720p", "1080p", "4K"], aspects: A_16_9, duration: vals(4, 6, 8), durationRules: VEO_DURATION_RULES,
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 3, image: IMG_ANY,
  },
  {
    id: "flux-3-max-video", elModel: "flux-3-max-video", name: "FLUX 3 Max Video",
    note: "Старший FLUX 3: до 1080p и 20 с, первый и последний кадр, опциональный звук",
    resolutions: R_720_1080, aspects: A_FLUX, duration: range(5, 20),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 0, image: IMG_HAPPYWAN,
  },
  {
    id: "flux-3-video", elModel: "flux-3-video", name: "FLUX 3 Video",
    note: "FLUX 3: до 1080p и 20 с, кадры и видео-исходник, опциональный звук",
    resolutions: R_720_1080, aspects: A_FLUX, duration: range(5, 20),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 0, image: IMG_HAPPYWAN, videos: CLIP_HAPPYWAN,
  },
  {
    id: "seedance-2.6-flash", elModel: "bytedance-seedance-v2.6-flash", name: "Seedance 2.6 Flash",
    note: "Быстрый и более доступный Seedance 2.6: до 1080p и 30 с",
    resolutions: R_720_1080, aspects: A_SEEDANCE, duration: range(4, 30),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 30, image: IMG_SEEDANCE_25, videos: CLIP_SEEDANCE_25,
  },
  {
    id: "seedance-2.5-flash", elModel: "bytedance-seedance-v2.5-flash", name: "Seedance 2.5 Flash",
    note: "Ускоренный Seedance 2.5: 480p и 720p, до 30 с",
    resolutions: R_480_720, aspects: A_SEEDANCE, duration: range(4, 30),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 30, image: IMG_SEEDANCE_25, videos: CLIP_SEEDANCE_25,
  },
  {
    id: "happywan", elModel: "happy-wan", name: "HappyWan",
    note: "Новый Wan: до 45 с и до 50 референсов",
    resolutions: R_480_1080, aspects: A_SEEDANCE, duration: range(2, 45),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 50, image: IMG_HAPPYWAN, videos: CLIP_HAPPYWAN,
  },
  {
    id: "wan-2.6", elModel: "wan-2.6", name: "Wan 2.6",
    note: "Wan 2.6: 720p и 1080p, до 15 с, первый кадр, видео- и аудио-референсы",
    resolutions: R_720_1080, aspects: A_WAN_26, duration: vals(5, 10, 15),
    sound: ALWAYS_SOUND, promptRequired: false, frames: 1, references: 0, image: IMG_WAN, videos: CLIP_WAN_26, audios: AUDIO_WAN_26,
  },
  {
    id: "seedance-2.0", elModel: "bytedance-seedance-v2", name: "Seedance 2.0",
    note: "Seedance до 4K, звук без доплаты",
    resolutions: R_SEED_FULL, aspects: A_SEEDANCE, duration: range(4, 15),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 9, image: IMG_ANY, videos: CLIP_SEEDANCE_20,
  },
  {
    id: "gemini-omni-flash-1.1", elModel: "gemini-omni-1.1-flash", name: "Gemini Omni Flash 1.1",
    note: "Google: быстро, звук всегда",
    resolutions: R_OMNI, aspects: A_16_9, duration: range(3, 10),
    sound: ALWAYS_SOUND, promptRequired: true, frames: 2, references: 7, image: IMG_OMNI, videos: CLIP_OMNI,
  },
  {
    id: "kling-o3-pro", elModel: "kling-o3-pro", name: "Kling O3 Pro",
    note: "Kling O3: до 4K и 15 с, кадры, референсы и видео, опциональный звук",
    resolutions: R_1080_4K, aspects: A_KLING, duration: range(3, 15),
    sound: SOUND_OFF, promptRequired: false, frames: 2, references: 7, total: 10, image: IMG_KLING_4, videos: CLIP_KLING_4,
  },
  {
    id: "kling-3.0-pro", elModel: "kling-3-pro", name: "Kling 3.0 Pro",
    note: "Первый и последний кадр, 1080p и 4K",
    resolutions: R_1080_4K, aspects: A_KLING, duration: range(3, 15),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 0, image: IMG_KLING_3,
  },
  {
    id: "minimax-h3-max", elModel: "minimax-h3-max", name: "MiniMax H3 Max",
    note: "Старший MiniMax H3: 480p и 768p, до 15 с, звук всегда",
    resolutions: ["480p", "768p"], aspects: A_SEEDANCE, duration: range(5, 15),
    sound: ALWAYS_SOUND, promptRequired: true, frames: 2, references: 9, image: IMG_MINIMAX, videos: CLIP_MINIMAX,
  },
  {
    id: "minimax-h3", elModel: "minimax-h3", name: "MiniMax H3",
    note: "MiniMax H3: до 4K и 15 с, кадры и референсы, звук всегда",
    resolutions: ["480p", "768p", "2K", "4K"], aspects: A_SEEDANCE, duration: range(5, 15),
    sound: ALWAYS_SOUND, promptRequired: true, frames: 2, references: 9, image: IMG_MINIMAX, videos: CLIP_MINIMAX,
  },
  {
    id: "ltx-2", elModel: "ltx-v2", name: "LTX 2 Pro",
    note: "Кинематографичный LTX 2: от 1080p до 4K, 6–10 с, опциональный звук",
    resolutions: R_LTX, aspects: A_LTX, duration: vals(6, 8, 10),
    sound: SOUND_ON, promptRequired: false, frames: 1, references: 0, image: IMG_WAN,
  },
  {
    id: "ltx-2-fast", elModel: "ltx-v2-fast", name: "LTX 2 Fast",
    note: "Быстрый и доступный LTX 2: от 1080p до 4K, до 20 с, опциональный звук",
    resolutions: R_LTX, aspects: A_LTX, duration: vals(6, 8, 10, 12, 14, 16, 18, 20),
    sound: SOUND_ON, promptRequired: false, frames: 1, references: 0, image: IMG_WAN,
  },
  {
    id: "runway-gen4.5", elModel: "runway-gen4-5", name: "Runway Gen-4.5",
    note: "Кинематографичный Runway Gen-4.5: 720p, 5–10 с, первый кадр, без звука",
    resolutions: ["720p"], aspects: A_WIDE, duration: vals(5, 8, 10),
    sound: NO_SOUND, promptRequired: false, frames: 1, references: 0, image: IMG_WAN,
  },
  {
    id: "veo-3.1-lite", elModel: "veo-3.1-lite-generate-001", name: "Veo 3.1 Lite",
    note: "Самый доступный Google Veo 3.1: 720p и 1080p, до 8 с, со звуком и без",
    resolutions: R_720_1080, aspects: A_16_9, duration: vals(4, 6, 8),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 0, image: IMG_ANY,
  },
  {
    id: "kling-omni-video", elModel: "kling-omni-video", name: "Kling O1 Video",
    note: "Универсальный Kling O1: 5 и 10 с, референсы и видео, сохранение звука",
    resolutions: ["1080p"], aspects: A_KLING, duration: vals(5, 10),
    sound: SOUND_KEEP, promptRequired: false, frames: 2, references: 7, total: 10, image: IMG_KLING_4, videos: CLIP_KLING_4,
  },
  {
    id: "kling-2.6-pro", elModel: "kling-2.6-pro", name: "Kling 2.6 Pro",
    note: "Kling 2.6: 5 и 10 с, первый и последний кадр, опциональный звук",
    resolutions: ["1080p"], aspects: A_KLING, duration: vals(5, 10),
    sound: SOUND_ON, promptRequired: false, frames: 2, references: 0, image: IMG_KLING_3,
  },
  {
    id: "kling-2.5-turbo", elModel: "kling-2.5-turbo", name: "Kling 2.5 Turbo",
    note: "Быстрый и доступный Kling: 5 и 10 с, первый и последний кадр, без звука",
    resolutions: ["1080p"], aspects: A_KLING, duration: vals(5, 10),
    sound: NO_SOUND, promptRequired: false, frames: 2, references: 0, image: IMG_KLING_3,
  },
  {
    id: "seedance-2.0-fast", elModel: "bytedance-seedance-v2-fast", name: "Seedance 2.0 Fast",
    note: "Seedance быстрее и дешевле, до 1080p",
    resolutions: R_480_1080, aspects: A_SEEDANCE, duration: range(4, 15),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 9, image: IMG_ANY, videos: CLIP_SEEDANCE_20,
  },
  {
    id: "seedance-2.0-mini", elModel: "bytedance-seedance-v2-mini", name: "Seedance 2.0 Mini",
    note: "Самый дешёвый Seedance, для проб",
    resolutions: R_480_720, aspects: A_SEEDANCE, duration: range(4, 15),
    sound: SOUND_ON, promptRequired: true, frames: 2, references: 9, image: IMG_ANY, videos: CLIP_SEEDANCE_20,
  },
  {
    id: "seedance-1.0-pro", elModel: "bytedance-seedance-v1-pro", name: "Seedance 1 Pro",
    note: "Доступный Seedance первого поколения: до 1080p и 12 с, без звука",
    resolutions: R_480_1080, aspects: A_SEEDANCE, duration: range(3, 12),
    sound: NO_SOUND, promptRequired: true, frames: 2, references: 0, image: IMG_ANY,
  },
  {
    id: "wan-2.5", elModel: "wan-2.5-preview-video", name: "Wan 2.5 Video",
    note: "Wan 2.5: 480p–1080p, 5 и 10 с, первый кадр, без звука",
    resolutions: R_480_1080, aspects: A_KLING, duration: vals(5, 10),
    sound: NO_SOUND, promptRequired: false, frames: 1, references: 0, image: IMG_WAN,
  },
  {
    id: "gemini-omni-flash", elModel: "gemini-omni-flash", name: "Gemini Omni Flash",
    note: "Базовый Google Omni: до 10 с, референсы картинок и видео, звук всегда",
    resolutions: ["720p"], aspects: A_16_9, duration: range(3, 10),
    sound: ALWAYS_SOUND, promptRequired: true, frames: 0, references: 7, image: IMG_OMNI, videos: CLIP_OMNI,
  },
];

/** Соответствие id видеомодели студии → model_id в таблице цен ElevenLabs. */
export const VIDEO_EL_MODELS: Record<string, string> = Object.fromEntries(VIDEO_SPECS.map((spec) => [spec.id, spec.elModel]));

function buildVideoModel(spec: VideoSpec, prices: ElevenLabsPriceTable): VideoModel {
  const rates = prices.videos[spec.elModel];
  if (!rates || rates.length === 0) throw new Error(`В таблице ElevenLabs нет ставок для видеомодели ${spec.id} (${spec.elModel})`);
  const resolutions = buildResolutions(spec.resolutions, spec.aspects).filter((r) => rates.some((rate) => rate.resolution === r.id));
  return {
    id: spec.id,
    name: spec.name,
    note: spec.note,
    modes: buildModes(spec.frames, spec.references > 0, spec.videos !== undefined, spec.audios !== undefined),
    duration: spec.duration,
    durationRules: spec.durationRules ?? [],
    resolutions,
    sound: spec.sound,
    promptRequired: spec.promptRequired,
    limits: {
      frames: spec.frames,
      references: spec.references,
      ...(spec.total !== undefined ? { total: spec.total } : {}),
      framesWithReferences: false,
      image: spec.image,
      videos: spec.videos ?? null,
      audios: spec.audios ?? null,
    },
    rates: rates.map((r) => ({ resolution: r.resolution, sound: r.sound, creditsPerSecond: r.creditsPerSecond })),
  };
}

/** Собрать каталог видео с учётом встроенной или переопределённой таблицы цен ElevenLabs. */
export function videoCatalogFor(prices: ElevenLabsPriceTable = ELEVENLABS_PRICES): VideoModel[] {
  return VIDEO_SPECS.map((spec) => buildVideoModel(spec, prices));
}

export const videoCatalog: VideoModel[] = videoCatalogFor(ELEVENLABS_PRICES);
export const videoModelById = (id: string): VideoModel | undefined => videoCatalog.find((model) => model.id === id);
export const videoModelName = (id: string): string | undefined => videoModelById(id)?.name;

/** Цена по каталогу видео — для сервера, скриптов и тестов. */
export const videoPricing = (markup: number, models: VideoModel[] = videoCatalog): VideoPricing => ({
  markup,
  version: videoPriceVersion(markup, models),
});
