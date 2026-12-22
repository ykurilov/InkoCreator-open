// Типы каталога видео ElevenLabs MCP. Общие для браузера и сервера.

export type VideoMode = { id: string; frames: ("first" | "last")[]; references: boolean; videos: boolean; audios: boolean };
export type VideoSound = { kind: "toggle"; path: string; default: boolean } | { kind: "always" } | { kind: "none" };
export type VideoSize = { width: number; height: number; aspect: string };

export type VideoRate = {
  resolution: string;
  sound: boolean | null;
  /** Кредиты ElevenLabs за секунду видео. */
  creditsPerSecond: number;
};

export type VideoImageLimits = {
  minSide: number;
  maxSide?: number;
  minRatio?: number;
  maxRatio?: number;
  maxBytes?: number;
};

export type VideoClipLimits = VideoImageLimits & {
  max: number;
  durationMs?: { min?: number; max?: number };
  totalDurationMs?: number;
  outputPlusVideosMaxS?: number;
  minArea?: number;
  maxArea?: number;
  minFps?: number;
  maxFps?: number;
  totalBytes?: number;
  files?: number;
  withFrames: boolean;
  paired: boolean;
  durationFromVideo: boolean;
  soundAllowed: boolean;
  noSize: boolean;
};

export type VideoAudioLimits = { max: number; durationMs?: { min?: number; max: number }; totalDurationMs?: number; maxBytes?: number; files?: number };

export type VideoModel = {
  id: string;
  name: string;
  note: string;
  modes: VideoMode[];
  duration: { min: number; max: number } | { values: number[] };
  durationRules: { whenInputs: ("references" | "frames")[]; values: number[] }[];
  resolutions: { id: string; value?: string; sizes: VideoSize[] }[];
  sound: VideoSound;
  promptRequired: boolean;
  limits: {
    frames: number;
    references: number;
    total?: number;
    framesWithReferences: boolean;
    image: VideoImageLimits;
    videos: VideoClipLimits | null;
    audios: VideoAudioLimits | null;
  };
  rates: VideoRate[];
};

export type PublicVideoCatalog = { priceVersion: string; models: VideoModel[] };
