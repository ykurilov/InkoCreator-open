// Что уйдёт в генерацию видео: единая чистая функция для панели промпта и сервера.
import { REFERENCE_LIMITS } from "./limits.ts";
import { videoPriceOf, type VideoPricing } from "./video-pricing.ts";
import type { VideoMode, VideoModel } from "./video-types.ts";

export type FrameInput = { id: string; width: number; height: number; kind?: "image" | "video" | "audio"; durationMs?: number; bytes?: number };

export type PlanInput = {
  frames: { first?: FrameInput; last?: FrameInput };
  references: FrameInput[];
  duration?: number;
  resolution?: string;
  aspect?: string;
  sound?: boolean;
  count: number;
};

export type DroppedReason =
  | "no_frames" | "no_last_frame" | "last_without_first" | "no_references" | "frames_without_references"
  | "over_limit" | "no_video_references" | "no_audio_references" | "videos_too_long" | "videos_too_heavy"
  | "audios_too_long" | "video_needs_image" | "image_needs_video";

export type InputIssue = "min_side" | "ratio" | "too_large" | "too_short" | "too_long" | "too_heavy";

export type VideoPlan = {
  mode: VideoMode;
  send: { first?: string; last?: string; references: string[] };
  dropped: { what: "first" | "last" | "reference"; id: string; reason: DroppedReason }[];
  options: { durations: number[] | { min: number; max: number }; resolutions: string[]; aspects: string[]; soundToggle: boolean; durationFromVideo: boolean };
  chosen: { duration: number; resolution: string; aspect: string; sound: "on" | "off" | "always" };
  size: { width: number; height: number } | null;
  issues: { what: "first" | "last" | "reference"; id: string; rule: InputIssue }[];
  price: { perVariant: number; total: number; version: string };
  promptRequired: boolean;
  canLaunch: boolean;
};

const DEFAULT_DURATION = 5;

const nearest = (values: number[], target: number): number =>
  values.reduce((best, value) => {
    const d = Math.abs(value - target);
    const bd = Math.abs(best - target);
    return d < bd || (d === bd && value < best) ? value : best;
  });

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const rangeOf = (duration: VideoModel["duration"]): number[] =>
  "values" in duration ? duration.values : Array.from({ length: duration.max - duration.min + 1 }, (_, i) => duration.min + i);

function nearestSize<T extends { width: number; height: number }>(sizes: T[], to: { width: number; height: number }): T {
  const target = Math.log(to.width / to.height);
  const dist = (s: T) => Math.abs(Math.log(s.width / s.height) - target);
  return sizes.reduce((best, s) => (dist(s) < dist(best) ? s : best));
}

type BoundsRules = { minSide: number; maxSide?: number; minRatio?: number; maxRatio?: number; minArea?: number; maxArea?: number };

function checkDimensions(
  item: { width: number; height: number },
  rules: BoundsRules,
  add: (rule: InputIssue) => void,
) {
  const ratio = item.width / item.height;
  const area = item.width * item.height;
  if (Math.min(item.width, item.height) < rules.minSide || (rules.minArea !== undefined && area < rules.minArea)) add("min_side");
  if ((rules.minRatio !== undefined && ratio < rules.minRatio) || (rules.maxRatio !== undefined && ratio > rules.maxRatio)) add("ratio");
  if ((rules.maxSide !== undefined && Math.max(item.width, item.height) > rules.maxSide) || (rules.maxArea !== undefined && area > rules.maxArea)) add("too_large");
}

export function planVideo(model: VideoModel, input: PlanInput, pricing: VideoPricing): VideoPlan {
  const dropped: VideoPlan["dropped"] = [];
  const { limits } = model;
  const clipLimits = limits.videos;
  const audioLimits = limits.audios;

  let { first, last } = input.frames;
  if (limits.frames === 0) {
    if (first) dropped.push({ what: "first", id: first.id, reason: "no_frames" });
    if (last) dropped.push({ what: "last", id: last.id, reason: "no_frames" });
    first = last = undefined;
  } else if (!first && last) {
    dropped.push({ what: "last", id: last.id, reason: "last_without_first" });
    last = undefined;
  } else if (last && limits.frames < 2) {
    dropped.push({ what: "last", id: last.id, reason: "no_last_frame" });
    last = undefined;
  }
  const totalBytesCap = clipLimits?.totalBytes;
  if (
    totalBytesCap !== undefined
    && first
    && last
    && (limits.image.maxBytes === undefined || ((first.bytes ?? 0) <= limits.image.maxBytes && (last.bytes ?? 0) <= limits.image.maxBytes))
    && (first.bytes ?? 0) + (last.bytes ?? 0) > totalBytesCap
  ) {
    dropped.push({ what: "last", id: last.id, reason: "videos_too_heavy" });
    last = undefined;
  }
  const sentFrames = [first, last].filter((f): f is FrameInput => f !== undefined);
  let totalBytes = sentFrames.reduce((sum, f) => sum + (f.bytes ?? 0), 0);

  const leftOut = (list: FrameInput[], reason: DroppedReason) => {
    for (const ref of list) dropped.push({ what: "reference", id: ref.id, reason });
  };
  const takeAllowed = (list: FrameInput[], allowed: boolean, noReason: DroppedReason, withFrames: boolean, cap: number): FrameInput[] => {
    if (!allowed) { leftOut(list, noReason); return []; }
    if (sentFrames.length > 0 && !withFrames) { leftOut(list, "frames_without_references"); return []; }
    const n = Math.max(0, cap);
    leftOut(list.slice(n), "over_limit");
    return list.slice(0, n);
  };

  let images = takeAllowed(
    input.references.filter((r) => r.kind !== "video" && r.kind !== "audio"),
    limits.references > 0,
    "no_references",
    limits.framesWithReferences,
    Math.min(limits.references, limits.total === undefined ? Infinity : limits.total - sentFrames.length),
  );
  if (totalBytesCap !== undefined) {
    images = images.filter((image) => {
      const bytes = image.bytes ?? 0;
      if (limits.image.maxBytes !== undefined && bytes > limits.image.maxBytes) return true;
      if (totalBytes + bytes > totalBytesCap) { leftOut([image], "videos_too_heavy"); return false; }
      totalBytes += bytes;
      return true;
    });
  }
  let videos = takeAllowed(
    input.references.filter((r) => r.kind === "video"),
    clipLimits !== null,
    "no_video_references",
    clipLimits?.withFrames ?? false,
    clipLimits ? Math.min(clipLimits.max, clipLimits.files === undefined ? Infinity : clipLimits.files - sentFrames.length - images.length) : 0,
  );
  let audios = input.references.filter((r) => r.kind === "audio");

  const rules = model.durationRules.filter((r) => r.whenInputs.some((k) => (k === "references" ? images.length > 0 : sentFrames.length > 0)));
  let durationValues = "values" in model.duration ? model.duration.values : null;
  for (const rule of rules) durationValues = (durationValues ?? rangeOf(model.duration)).filter((v) => rule.values.includes(v));
  const wanted = input.duration ?? DEFAULT_DURATION;
  let duration = durationValues
    ? nearest(durationValues, wanted)
    : clamp(Math.round(wanted), (model.duration as { min: number; max: number }).min, (model.duration as { min: number; max: number }).max);

  if (clipLimits) {
    const durationCap = Math.min(
      clipLimits.totalDurationMs ?? Infinity,
      clipLimits.outputPlusVideosMaxS === undefined ? Infinity : (clipLimits.outputPlusVideosMaxS - duration) * 1000,
    );
    let totalMs = 0;
    videos = videos.filter((clip) => {
      const ms = clip.durationMs ?? 0;
      const bytes = clip.bytes ?? 0;
      if (clipLimits.durationMs?.max !== undefined && ms > clipLimits.durationMs.max) return true;
      if (clipLimits.maxBytes !== undefined && bytes > clipLimits.maxBytes) return true;
      if (totalMs + ms > durationCap) { leftOut([clip], "videos_too_long"); return false; }
      if (totalBytesCap !== undefined && totalBytes + bytes > totalBytesCap) { leftOut([clip], "videos_too_heavy"); return false; }
      totalMs += ms;
      totalBytes += bytes;
      return true;
    });
    if (clipLimits.paired && images.length > 0 && videos.length === 0) {
      leftOut(images, "image_needs_video");
      images = [];
      totalBytes = sentFrames.reduce((sum, f) => sum + (f.bytes ?? 0), 0);
    } else if (clipLimits.paired && videos.length > 0 && images.length === 0) {
      leftOut(videos, "video_needs_image");
      videos = [];
      totalBytes = sentFrames.reduce((sum, f) => sum + (f.bytes ?? 0), 0);
    }
  }

  audios = takeAllowed(
    audios,
    audioLimits !== null,
    "no_audio_references",
    model.modes.some((c) => c.audios && c.frames.length > 0),
    audioLimits ? Math.min(audioLimits.max, audioLimits.files === undefined ? Infinity : audioLimits.files - sentFrames.length - images.length - videos.length) : 0,
  );
  if (audioLimits) {
    let totalAudioMs = 0;
    audios = audios.filter((track) => {
      const ms = track.durationMs ?? 0;
      const bytes = track.bytes ?? 0;
      if (audioLimits.durationMs !== undefined && ms > audioLimits.durationMs.max) return true;
      if (audioLimits.maxBytes !== undefined && bytes > audioLimits.maxBytes) return true;
      if (audioLimits.totalDurationMs !== undefined && totalAudioMs + ms > audioLimits.totalDurationMs) { leftOut([track], "audios_too_long"); return false; }
      if (totalBytesCap !== undefined && totalBytes + bytes > totalBytesCap) { leftOut([track], "videos_too_heavy"); return false; }
      totalAudioMs += ms;
      totalBytes += bytes;
      return true;
    });
  }

  const withVideos = videos.length > 0;
  const durationFromVideo = withVideos && clipLimits!.durationFromVideo;
  if (durationFromVideo) {
    duration = Math.ceil(videos.reduce((sum, c) => sum + (c.durationMs ?? 0), 0) / 1000 - 1e-9);
    durationValues = [duration];
  }

  const frameKinds = first ? (last ? ["first", "last"] : ["first"]) : [];
  const mode = model.modes.find(
    (c) =>
      c.references === images.length > 0 &&
      c.videos === withVideos &&
      c.audios === audios.length > 0 &&
      c.frames.length === frameKinds.length &&
      c.frames.every((k, i) => k === frameKinds[i]),
  );
  if (!mode) {
    throw new Error(`У модели ${model.id} нет режима для кадров [${frameKinds.join(", ")}], ${images.length} картинок, ${videos.length} видео и ${audios.length} аудио`);
  }
  const sentIds = new Set([...images, ...videos, ...audios].map((r) => r.id));

  const resolutions = model.resolutions;
  const resolution = resolutions.find((c) => c.id === input.resolution) ?? resolutions[0]!;
  let size = resolution.sizes.find((c) => c.aspect === input.aspect) ?? resolution.sizes[0]!;
  if (first) size = nearestSize(resolution.sizes, first);

  const requestSize: VideoPlan["size"] = withVideos && clipLimits!.noSize ? null : { width: size.width, height: size.height };

  const issues: VideoPlan["issues"] = [];
  const imageBounds: BoundsRules = { ...limits.image, minSide: Math.max(limits.image.minSide, REFERENCE_LIMITS.minReferenceSide) };
  const checked = [
    ...(first ? [{ what: "first" as const, image: first }] : []),
    ...(last ? [{ what: "last" as const, image: last }] : []),
    ...images.map((image) => ({ what: "reference" as const, image })),
  ];
  for (const { what, image } of checked) {
    checkDimensions(image, imageBounds, (rule) => issues.push({ what, id: image.id, rule }));
    if (limits.image.maxBytes !== undefined && (image.bytes ?? 0) > limits.image.maxBytes) issues.push({ what, id: image.id, rule: "too_heavy" });
  }
  for (const clip of videos) {
    const r = clipLimits!;
    const add = (rule: InputIssue) => issues.push({ what: "reference", id: clip.id, rule });
    checkDimensions(clip, r, add);
    const ms = clip.durationMs ?? 0;
    if (r.durationMs?.min !== undefined && ms < r.durationMs.min) add("too_short");
    if (r.durationMs?.max !== undefined && ms > r.durationMs.max) add("too_long");
    if (r.maxBytes !== undefined && (clip.bytes ?? 0) > r.maxBytes) add("too_heavy");
  }
  for (const track of audios) {
    const ms = track.durationMs ?? 0;
    if (audioLimits!.durationMs?.min !== undefined && ms < audioLimits!.durationMs.min) issues.push({ what: "reference", id: track.id, rule: "too_short" });
    if (audioLimits!.durationMs !== undefined && ms > audioLimits!.durationMs.max) issues.push({ what: "reference", id: track.id, rule: "too_long" });
    if (audioLimits!.maxBytes !== undefined && (track.bytes ?? 0) > audioLimits!.maxBytes) issues.push({ what: "reference", id: track.id, rule: "too_heavy" });
  }

  const soundToggle = model.sound.kind === "toggle" && !(withVideos && !clipLimits!.soundAllowed);
  const sound = model.sound.kind === "always" ? "always" : !soundToggle ? "off" : (input.sound ?? (model.sound as { default: boolean }).default) ? "on" : "off";
  const price = videoPriceOf(
    model,
    { resolution: resolution.id, duration, sound: sound === "on", count: input.count },
    pricing.markup,
  );

  return {
    mode,
    send: { ...(first ? { first: first.id } : {}), ...(last ? { last: last.id } : {}), references: input.references.filter((r) => sentIds.has(r.id)).map((r) => r.id) },
    dropped,
    options: { durations: durationValues ?? (model.duration as { min: number; max: number }), resolutions: resolutions.map((r) => r.id), aspects: resolution.sizes.map((s) => s.aspect), soundToggle, durationFromVideo },
    chosen: { duration, resolution: resolution.id, aspect: size.aspect, sound },
    size: requestSize,
    issues,
    price: { ...price, version: pricing.version },
    promptRequired: first === undefined,
    canLaunch: issues.length === 0,
  };
}

export function durationForClip(model: VideoModel, clipMs: number, otherClipsMs = 0): number | null {
  const clipLimits = model.limits.videos;
  if (!clipLimits || clipLimits.durationFromVideo) return null;
  const allowed = rangeOf(model.duration).filter(
    (v) => clipLimits.outputPlusVideosMaxS === undefined || v * 1000 + clipMs + otherClipsMs <= clipLimits.outputPlusVideosMaxS * 1000,
  );
  return allowed.length ? nearest(allowed, Math.round(clipMs / 1000)) : null;
}

export function aspectForClip(model: VideoModel, resolutionId: string, clip: { width: number; height: number }): string | null {
  const clipLimits = model.limits.videos;
  if (!clipLimits || clipLimits.noSize || !(clip.width > 0 && clip.height > 0)) return null;
  const res = model.resolutions.find((c) => c.id === resolutionId) ?? model.resolutions[0];
  return res ? nearestSize(res.sizes, clip).aspect : null;
}
