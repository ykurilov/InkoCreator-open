import type { GenerationReference } from "@shared/api/generations";
import { planVideo, type FrameInput, type PlanInput, type VideoPlan } from "@shared/video-plan";
import type { VideoPricing } from "@shared/video-pricing";
import type { PublicVideoCatalog, VideoModel } from "@shared/video-types";
import { storedSize } from "@/features/references/checks";

export type PromptReference = Pick<GenerationReference, "id" | "thumbUrl" | "source"> &
  Partial<Pick<GenerationReference, "kind" | "width" | "height" | "durationMs" | "bytes">>;
export type VideoSettings = { modelId: string; duration: number; resolution: string; aspect: string; sound: boolean; count: number };
export type VideoFrames = { first?: PromptReference; last?: PromptReference };
export type VideoDraft = VideoSettings & { references: PromptReference[]; frames: VideoFrames };
export type VideoCatalog = { markup: number; video: PublicVideoCatalog };
export type ResolvedVideoPlan = { model: VideoModel; settings: VideoSettings; plan: VideoPlan };

export const MAX_VIDEO_COUNT = 4;
export const DEFAULT_VIDEO_DRAFT: VideoDraft = { modelId: "", duration: 5, resolution: "", aspect: "", sound: true, count: 1, references: [], frames: {} };
export const isVideoReference = (r: PromptReference) => r.kind === "video";
export const videoReferenceIds = (refs: PromptReference[]): ReadonlySet<string> => new Set(refs.filter(isVideoReference).map((r) => r.id));
export const audioReferenceIds = (refs: PromptReference[]): ReadonlySet<string> => new Set(refs.filter((r) => r.kind === "audio").map((r) => r.id));
export const videoPricingOf = (catalog: VideoCatalog): VideoPricing => ({ markup: catalog.markup, version: catalog.video.priceVersion });
export const videoModelOf = (catalog: PublicVideoCatalog, modelId: string): VideoModel | undefined => catalog.models.find((m) => m.id === modelId) ?? catalog.models[0];

export function tryPlanVideo(model: VideoModel, input: PlanInput, pricing: VideoPricing): VideoPlan | null {
  if (model.resolutions.length === 0) return null;
  try {
    return planVideo(model, input, pricing);
  } catch {
    return null;
  }
}

function candidateResolutions(model: VideoModel, preferred?: string): string[] {
  const ids = model.resolutions.filter((r) => r.sizes.length > 0).map((r) => r.id);
  if (preferred && ids.includes(preferred)) return [preferred, ...ids.filter((id) => id !== preferred)];
  return ids;
}

function candidateSounds(model: VideoModel, preferred?: boolean): (boolean | undefined)[] {
  if (model.sound.kind !== "toggle") return [undefined];
  const first = preferred ?? model.sound.default;
  return [first, !first];
}

function frameInputOf(ref: PromptReference, model: VideoModel, settings: VideoSettings): FrameInput {
  if (isVideoReference(ref) || ref.kind === "audio") {
    return { id: ref.id, kind: ref.kind === "audio" ? "audio" : "video", width: ref.width ?? 0, height: ref.height ?? 0, durationMs: ref.durationMs ?? 0, bytes: ref.bytes ?? 0 };
  }
  const bytes = typeof ref.bytes === "number" && Number.isFinite(ref.bytes) ? ref.bytes : undefined;
  if (ref.width !== undefined && ref.height !== undefined) return { id: ref.id, ...storedSize({ width: ref.width, height: ref.height }), ...(bytes !== undefined ? { bytes } : {}) };
  const res = model.resolutions.find((c) => c.id === settings.resolution) ?? model.resolutions[0];
  const size = res?.sizes.find((c) => c.aspect === settings.aspect) ?? res?.sizes[0];
  return { id: ref.id, width: size?.width ?? 0, height: size?.height ?? 0, ...(bytes !== undefined ? { bytes } : {}) };
}

function buildPlanInput(
  model: VideoModel,
  settings: VideoSettings,
  overrides: { resolution: string; sound?: boolean; duration?: number; count: number },
  withInputs?: { frames: VideoFrames; references: PromptReference[] },
): PlanInput {
  const stepSettings: VideoSettings = {
    ...settings,
    modelId: model.id,
    resolution: overrides.resolution,
    ...(overrides.sound !== undefined ? { sound: overrides.sound } : {}),
    ...(overrides.duration !== undefined ? { duration: overrides.duration } : {}),
  };
  const input = (r: PromptReference) => frameInputOf(r, model, stepSettings);
  return {
    frames: withInputs
      ? {
          ...(withInputs.frames.first ? { first: input(withInputs.frames.first) } : {}),
          ...(withInputs.frames.last ? { last: input(withInputs.frames.last) } : {}),
        }
      : {},
    references: withInputs ? withInputs.references.map(input) : [],
    duration: overrides.duration,
    resolution: overrides.resolution,
    aspect: settings.aspect,
    sound: overrides.sound,
    count: overrides.count,
  };
}

function findWorkingPlan(
  model: VideoModel,
  settings: VideoSettings,
  pricing: VideoPricing,
  withInputs?: { frames: VideoFrames; references: PromptReference[] },
): VideoPlan | null {
  const resolutions = candidateResolutions(model, settings.resolution);
  if (resolutions.length === 0) return null;
  const sounds = candidateSounds(model, settings.sound);
  const durations = Number.isFinite(settings.duration) ? [settings.duration, undefined] : [undefined];
  const count = Math.min(Math.max(1, Math.round(settings.count) || 1), MAX_VIDEO_COUNT);

  for (const resolution of resolutions) {
    for (const sound of sounds) {
      for (const duration of durations) {
        const plan = tryPlanVideo(model, buildPlanInput(model, settings, { resolution, sound, duration, count }, withInputs), pricing);
        if (plan) return plan;
      }
    }
  }
  return null;
}

export function fitVideoSettings(settings: VideoSettings, model: VideoModel, pricing: VideoPricing): VideoSettings | null {
  const plan = findWorkingPlan(model, { ...settings, count: 1 }, pricing);
  if (!plan) return null;
  return {
    modelId: model.id,
    duration: plan.chosen.duration,
    resolution: plan.chosen.resolution,
    aspect: plan.chosen.aspect,
    sound: plan.options.soundToggle ? plan.chosen.sound === "on" : settings.sound,
    count: Math.min(Math.max(1, Math.round(settings.count) || 1), MAX_VIDEO_COUNT),
  };
}

export function hasWorkingVideoModel(catalog: PublicVideoCatalog | undefined, markup: number): boolean {
  if (!catalog || catalog.models.length === 0) return false;
  const pricing: VideoPricing = { markup, version: catalog.priceVersion };
  return catalog.models.some((model) => fitVideoSettings(DEFAULT_VIDEO_DRAFT, model, pricing) !== null);
}

export function resolveVideoPlan(video: VideoDraft, catalog: VideoCatalog, patch: Partial<VideoSettings> = {}): ResolvedVideoPlan | null {
  const merged: VideoSettings = { ...video, ...patch };
  const pricing = videoPricingOf(catalog);
  const preferred = videoModelOf(catalog.video, merged.modelId);
  if (!preferred) return null;
  const candidates = patch.modelId !== undefined
    ? [preferred]
    : [preferred, ...catalog.video.models.filter((m) => m.id !== preferred.id)];

  for (const model of candidates) {
    const fitted = fitVideoSettings(merged, model, pricing);
    if (!fitted) continue;
    const plan = findWorkingPlan(model, fitted, pricing, { frames: video.frames, references: video.references });
    if (plan) {
      return {
        model,
        settings: {
          ...fitted,
          duration: plan.chosen.duration,
          resolution: plan.chosen.resolution,
          aspect: plan.chosen.aspect,
          sound: plan.options.soundToggle ? plan.chosen.sound === "on" : fitted.sound,
        },
        plan,
      };
    }
  }
  return null;
}

export function tryVideoPatchPlan(video: VideoDraft, catalog: VideoCatalog, current: VideoPlan, patch: Partial<VideoSettings>): VideoPlan | null {
  const resolved = resolveVideoPlan(video, catalog);
  if (!resolved) return null;
  const { model } = resolved;
  const pricing = videoPricingOf(catalog);
  const baseSound = current.options.soundToggle ? current.chosen.sound === "on" : video.sound;
  const baseSettings: VideoSettings = {
    modelId: model.id,
    duration: current.chosen.duration,
    resolution: current.chosen.resolution,
    aspect: current.chosen.aspect,
    sound: baseSound,
    count: Math.min(Math.max(1, Math.round(video.count) || 1), MAX_VIDEO_COUNT),
  };
  const withInputs = { frames: video.frames, references: video.references };

  if (patch.resolution !== undefined) {
    const sounds = candidateSounds(model, patch.sound ?? baseSound);
    for (const sound of sounds) {
      const plan = tryPlanVideo(
        model,
        buildPlanInput(model, baseSettings, { resolution: patch.resolution, sound, duration: patch.duration ?? baseSettings.duration, count: baseSettings.count }, withInputs),
        pricing,
      );
      if (plan && plan.chosen.resolution === patch.resolution) return plan;
    }
    return null;
  }

  if (patch.sound !== undefined) {
    const plan = tryPlanVideo(
      model,
      buildPlanInput(model, baseSettings, { resolution: baseSettings.resolution, sound: patch.sound, duration: patch.duration ?? baseSettings.duration, count: baseSettings.count }, withInputs),
      pricing,
    );
    return plan && plan.options.soundToggle && (plan.chosen.sound === "on") === patch.sound ? plan : null;
  }

  if (patch.duration !== undefined) {
    const plan = tryPlanVideo(
      model,
      buildPlanInput(model, baseSettings, { resolution: baseSettings.resolution, sound: model.sound.kind === "toggle" ? baseSound : undefined, duration: patch.duration, count: baseSettings.count }, withInputs),
      pricing,
    );
    return plan && plan.chosen.duration === patch.duration ? plan : null;
  }

  return tryVideoPlanOf(video, catalog, patch);
}

export function tryVideoPlanOf(video: VideoDraft, catalog: VideoCatalog, patch: Partial<VideoSettings> = {}): VideoPlan | null {
  return resolveVideoPlan(video, catalog, patch)?.plan ?? null;
}

export function videoPlanOf(video: VideoDraft, catalog: VideoCatalog, patch: Partial<VideoSettings> = {}): VideoPlan {
  const plan = tryVideoPlanOf(video, catalog, patch);
  if (!plan) throw new Error("В каталоге нет моделей видео");
  return plan;
}
