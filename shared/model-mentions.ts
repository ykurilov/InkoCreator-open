// Перевод ссылок «@Image_N», «@Video_N» и «@Audio_N» в форму, которую понимает модель, и лимиты промптов.
import { MAX_PROMPT_LENGTH } from "./prompt-length.ts";
import { splitMentions } from "./prompt-mentions.ts";

export type MentionForm = {
  /** Как назвать N-ю картинку и N-й ролик (с единицы). */
  image: (n: number) => string;
  video: (n: number) => string;
  /** Как назвать N-е аудио; нет — «reference audio N». */
  audio?: (n: number) => string;
  /** Кадры входят в счёт картинок и идут перед референсами (Kling 4.0). */
  framesCountAsImages?: boolean;
};

const PLAIN: MentionForm = { image: (n) => `reference image ${n}`, video: (n) => `reference video ${n}` };
const SPACED: MentionForm = { image: (n) => `Image ${n}`, video: (n) => `Video ${n}` };
const LOWER: MentionForm = { image: (n) => `image ${n}`, video: (n) => `video ${n}`, audio: (n) => `audio ${n}` };
const SEEDANCE_TAGS: MentionForm = { image: (n) => `@Image${n}`, video: (n) => `@Video${n}` };
const ORDINALS = ["first", "second", "third", "fourth", "fifth"];
const ORDINAL: MentionForm = {
  image: (n) => (ORDINALS[n - 1] ? `the ${ORDINALS[n - 1]} image` : `image ${n}`),
  video: (n) => `video ${n}`,
};
const KLING_TAGS: MentionForm = { image: (n) => `<<<image_${n}>>>`, video: (n) => `<<<video_${n}>>>`, framesCountAsImages: true };

const mapGroups = <T>(groups: readonly [T, readonly string[]][]): Record<string, T> =>
  Object.fromEntries(groups.flatMap(([value, ids]) => ids.map((id) => [id, value] as const)));

/** Таблица по нашим id моделей. Модели нет в таблице — простые слова. */
export const MENTION_FORMS: Record<string, MentionForm> = mapGroups([
  [PLAIN, [
    "gpt-image-2.6-sunburst", "gpt-image-2", "nano-banana-2", "nano-banana-2-lite", "nano-banana",
    "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
    "nano-banana-3", "nano-banana-2.1", "nano-banana-pro", "seedream-5.5", "seedream-5.0-pro",
    "bytedance-seedream-5-lite", "bytedance-seedream-4.5", "bytedance-seedream-4",
    "flux-2-pro", "flux-1-kontext", "recraft-v4.1", "recraft-v4.1-flash",
    "recraft-v4.1-pro-vector", "recraft-v4", "krea-3", "krea-2-large", "krea-2-medium", "muse-image-2",
    "runway-gen4-image", "wan-2.5-preview-image", "kling-2.6-pro", "kling-2.5-turbo",
    "gemini-omni-1.2-flash", "gemini-omni-flash-1.1", "gemini-omni-flash",
    "veo-3.1-fast", "veo-3.1", "veo-3.1-lite", "kling-3.0-pro", "ltx-2", "ltx-2-fast", "runway-gen4.5",
  ]],
  [SPACED, [
    "seedance-1.0-pro", "happywan",
    "wan-2.6", "wan-2.5", "seedance-2.0", "seedance-2.0-fast", "seedance-2.0-mini",
    "minimax-h3", "minimax-h3-max",
  ]],
  [ORDINAL, ["ideogram-4.6", "ideogram-4.5"]],
  [LOWER, ["flux-3-image", "flux-3-video", "flux-3-max-video"]],
  [KLING_TAGS, ["kling-4.5-preview", "kling-4.0", "kling-o3-pro", "kling-omni-video"]],
  [SEEDANCE_TAGS, ["seedance-2.6", "seedance-2.6-flash", "seedance-2.5", "seedance-2.5-flash"]],
]);

/** Что уходит в модель вместе с промптом: сколько кадров, картинок-референсов, роликов и аудио. */
export type PromptInputs = { frames: number; images: number; videos: number; audios?: number };

/** Промпт для модели: ссылки с номером больше числа референсов остаются текстом. */
export function promptForModel(modelId: string, prompt: string, input: PromptInputs): string {
  const form = MENTION_FORMS[modelId] ?? PLAIN;
  return splitMentions(prompt)
    .map((part) => {
      if (part.kind === "text") return part.text;
      const sent = part.of === "video" ? input.videos : part.of === "audio" ? (input.audios ?? 0) : input.images;
      if (part.number > sent) return part.text;
      if (part.of === "video") return form.video(part.number);
      if (part.of === "audio") return form.audio ? form.audio(part.number) : `reference audio ${part.number}`;
      return form.image(part.number + (form.framesCountAsImages ? input.frames : 0));
    })
    .join("");
}

/** Сколько символов промпта модель принимает. Нет в таблице — наш общий лимит. */
export const MODEL_PROMPT_LIMITS: Record<string, number> = mapGroups([
  [50_000, ["seedance-2.5"]],
  [45_000, ["nano-banana-2", "nano-banana-2-lite", "nano-banana", "nano-banana-3", "nano-banana-2.1", "nano-banana-pro"]],
  [40_000, ["gemini-omni-flash-1.1"]],
  [32_000, [
    "gpt-image-2.6-sunburst", "gpt-image-2", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
    "bytedance-seedream-5-lite", "bytedance-seedream-4.5", "bytedance-seedream-4",
    "flux-3-image", "flux-2-pro", "muse-image-2",
    "flux-3-video", "flux-3-max-video", "veo-3.1-lite", "gemini-omni-1.2-flash", "gemini-omni-flash",
  ]],
  [26_000, ["kling-4.0"]],
  [25_000, ["happywan"]],
  [22_000, ["kling-4.5-preview"]],
  [12_000, ["seedance-2.6", "seedance-2.6-flash", "seedance-2.5-flash", "seedance-1.0-pro"]],
  [10_000, [
    "seedream-5.5", "ideogram-4.6", "ideogram-4.5",
    "recraft-v4.1", "recraft-v4.1-flash", "recraft-v4.1-pro-vector", "recraft-v4",
    "seedance-2.0", "seedance-2.0-fast", "seedance-2.0-mini",
  ]],
  [7_000, ["minimax-h3", "minimax-h3-max"]],
  [5_000, ["krea-3", "krea-2-large", "krea-2-medium", "ltx-2", "ltx-2-fast"]],
  [3_000, ["seedream-5.0-pro", "veo-3.1-fast", "veo-3.1"]],
  [2_500, ["kling-o3-pro", "kling-omni-video", "kling-3.0-pro", "kling-2.6-pro", "kling-2.5-turbo"]],
  [2_000, ["flux-1-kontext", "wan-2.5-preview-image"]],
  [1_500, ["wan-2.6", "wan-2.5"]],
  [1_000, ["runway-gen4-image", "runway-gen4.5"]],
]);

/** Модели, у которых не-латиница считается строже: доля латиницы + доля остального ≤ 1 (Kling 4.0). */
const NON_ASCII_LIMITS: Record<string, number> = { "kling-4.0": 11_000 };

export const promptLimitOf = (modelId: string): number => Math.min(MODEL_PROMPT_LIMITS[modelId] ?? MAX_PROMPT_LENGTH, MAX_PROMPT_LENGTH);

function promptLoad(modelId: string, prompt: string): number {
  const nonAsciiLimit = NON_ASCII_LIMITS[modelId];
  if (nonAsciiLimit === undefined) return prompt.length / promptLimitOf(modelId);
  const nonAscii = prompt.replace(/[\x00-\x7F]/g, "").length;
  return (prompt.length - nonAscii) / promptLimitOf(modelId) + nonAscii / nonAsciiLimit;
}

/** Почему переведённый промпт не уйдёт: длиннее лимита модели. null — уйдёт. */
export function modelPromptIssue(modelId: string, modelPrompt: string): string | null {
  const load = promptLoad(modelId, modelPrompt);
  if (load <= 1) return null;
  const fits = Math.floor(modelPrompt.length / load);
  return `Промпт длиннее, чем принимает модель: около ${fits} символов, а здесь ${modelPrompt.length} (ссылки на референсы модель получает словами). Сократите текст`;
}
