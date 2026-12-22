import { useSyncExternalStore } from "react";
import type { GenerationDetails } from "@shared/api/generations";
import type { ReferenceLookupResponse } from "@shared/api/references";
import { AUTO_ASPECT, autoResolutions, fitQualityResolution, nearestAspect, type PublicCatalog, type PublicModel } from "@shared/catalog-core";
import { canonicalToDraft } from "@shared/prompt-mentions";
import { aspectForClip, durationForClip } from "@shared/video-plan";
import type { PublicVideoCatalog, VideoModel } from "@shared/video-types";
import { readStored, writeStored } from "@/app/storage";
import { api } from "@/lib/api";
import { adoptOrphanMentions, mentionRefsOf } from "./mentions";
import { DEFAULT_VIDEO_DRAFT, fitVideoSettings, hasWorkingVideoModel, videoModelOf, type PromptReference, type VideoDraft, type VideoFrames, type VideoSettings } from "./video-draft";

export type { PromptReference, VideoDraft, VideoFrames, VideoSettings } from "./video-draft";
export type PromptMode = "image" | "video";
export type StudioCatalog = PublicCatalog & { video?: PublicVideoCatalog };
export type PromptSettings = { modelId: string; quality?: string; background?: "transparent"; resolution: string; aspect: string; count: number };
type PromptDraft = PromptSettings & { prompt: string; mode: PromptMode; references: PromptReference[]; video: VideoDraft };
export type PromptState = PromptDraft & { otherReferences?: PromptReference[] };

const SHARED_DRAFT_KEY = "yk-prompt-draft";
const draftKey = (id: string) => `${SHARED_DRAFT_KEY}:${id}`;
export const DEFAULT_SETTINGS: PromptSettings = { modelId: "gpt-image-2.6-sunburst", quality: "medium", resolution: "1K", aspect: AUTO_ASPECT, count: 2 };

const emptyDraft = (): PromptDraft => ({ ...DEFAULT_SETTINGS, prompt: "", mode: "image", references: [], video: { ...DEFAULT_VIDEO_DRAFT, references: [], frames: {} } });
const text = (v: unknown, fb: string) => (typeof v === "string" ? v : fb);
const num = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb);
const list = (v: unknown): PromptReference[] => (Array.isArray(v) ? (v as PromptReference[]) : []);

function readVideo(value: unknown): VideoDraft {
  if (typeof value !== "object" || value === null) return emptyDraft().video;
  const v = value as Partial<Record<keyof VideoDraft, unknown>>;
  const f = (typeof v.frames === "object" && v.frames !== null ? v.frames : {}) as VideoFrames;
  return {
    modelId: text(v.modelId, DEFAULT_VIDEO_DRAFT.modelId),
    duration: num(v.duration, DEFAULT_VIDEO_DRAFT.duration),
    resolution: text(v.resolution, DEFAULT_VIDEO_DRAFT.resolution),
    aspect: text(v.aspect, DEFAULT_VIDEO_DRAFT.aspect),
    sound: typeof v.sound === "boolean" ? v.sound : DEFAULT_VIDEO_DRAFT.sound,
    count: num(v.count, DEFAULT_VIDEO_DRAFT.count),
    references: list(v.references),
    frames: { ...(f.first ? { first: f.first } : {}), ...(f.last ? { last: f.last } : {}) },
  };
}

function readDraft(id: string): PromptDraft {
  const raw = readStored(draftKey(id));
  if (!raw) return emptyDraft();
  try {
    const d = JSON.parse(raw) as Partial<Record<keyof PromptDraft, unknown>>;
    return {
      prompt: text(d.prompt, ""),
      mode: d.mode === "video" ? "video" : "image",
      modelId: text(d.modelId, DEFAULT_SETTINGS.modelId),
      quality: typeof d.quality === "string" ? d.quality : undefined,
      background: d.background === "transparent" ? "transparent" : undefined,
      resolution: text(d.resolution, DEFAULT_SETTINGS.resolution),
      aspect: text(d.aspect, DEFAULT_SETTINGS.aspect),
      count: num(d.count, DEFAULT_SETTINGS.count),
      references: list(d.references),
      video: readVideo(d.video),
    };
  } catch { return emptyDraft(); }
}

const viewOf = (v: PromptDraft): PromptState =>
  v.mode === "video" ? { ...v, references: v.video.references, otherReferences: v.references } : { ...v, otherReferences: v.video.references };

let draft: PromptDraft = emptyDraft();
let view: PromptState = viewOf(draft);
let catalog: StudioCatalog | null = null;
let userId: string | null = null;
const listeners = new Set<() => void>();

const settingsOf = (v: PromptSettings): PromptSettings => ({
  modelId: v.modelId,
  ...(v.quality ? { quality: v.quality } : {}),
  ...(v.background ? { background: v.background } : {}),
  resolution: v.resolution, aspect: v.aspect, count: v.count,
});

function fitVideo(video: VideoDraft, patch: Partial<VideoSettings>, known: PublicVideoCatalog, markup: number): VideoDraft {
  const merged = { ...video, ...patch };
  const pricing = { markup, version: known.priceVersion };
  const preferred = videoModelOf(known, merged.modelId);
  const candidates = preferred ? [preferred, ...known.models.filter((m) => m.id !== preferred.id)] : known.models;
  for (const model of candidates) {
    const fitted = fitVideoSettings(merged, model, pricing);
    if (fitted) return { ...video, ...fitted };
  }
  return video;
}

function fitToCatalog(value: PromptDraft, known: StudioCatalog): PromptDraft {
  const model = known.models.find((m) => m.id === value.modelId) ?? known.models.find((m) => m.id === DEFAULT_SETTINGS.modelId) ?? known.models[0];
  const { quality: _q, background: _b, ...rest } = value;
  const fitted = model ? { ...rest, ...fitToModel(settingsOf(value), model, value.references.length) } : value;
  return known.video && known.video.models.length > 0 ? { ...fitted, video: fitVideo(value.video, {}, known.video, known.markup) } : fitted;
}

function set(next: PromptDraft) {
  draft = catalog ? fitToCatalog(next, catalog) : next;
  view = viewOf(draft);
  if (userId) writeStored(draftKey(userId), JSON.stringify(draft));
  listeners.forEach((l) => l());
}

export function fitToModel(settings: PromptSettings, model: PublicModel, referenceCount = 0, keep: "aspect" | "resolution" = "aspect"): PromptSettings {
  const background = model.transparency && settings.background === "transparent" ? settings.background : undefined;
  const qualities = model.qualities.map((q) => q.id as string);
  const chosenQuality = qualities.length === 0 ? undefined
    : settings.quality && qualities.includes(settings.quality) ? settings.quality
      : (qualities.includes("medium") ? "medium" : qualities[0]);
  let resolution: string = (model.resolutions as string[]).includes(settings.resolution) ? settings.resolution : model.resolutions.at(-1)!;
  let aspect = (model.aspects as string[]).includes(settings.aspect) ? settings.aspect : nearestAspect(model.aspects, settings.aspect);
  if (settings.aspect === AUTO_ASPECT) {
    const auto = autoResolutions(model, referenceCount) as string[];
    if (auto.includes(resolution)) aspect = AUTO_ASPECT;
    else if (auto.length > 0 && keep === "aspect") { aspect = AUTO_ASPECT; resolution = auto.at(-1)!; }
  }
  const fitted = fitQualityResolution(model, { quality: chosenQuality, resolution }, keep === "resolution" ? "resolution" : "quality");
  return {
    modelId: model.id,
    ...(fitted.quality ? { quality: fitted.quality } : {}),
    ...(background ? { background } : {}),
    resolution: fitted.resolution,
    aspect,
    count: Math.min(Math.max(1, Math.round(settings.count)), model.maxCount),
  };
}

export function withSettings(value: PromptState, patch: Partial<PromptSettings>, known: PublicCatalog): PromptSettings {
  const merged = { ...settingsOf(value), ...patch };
  const model = known.models.find((m) => m.id === merged.modelId) ?? known.models[0];
  return model ? fitToModel(merged, model, value.references.length, patch.resolution && !patch.aspect ? "resolution" : "aspect") : settingsOf(value);
}

const withReferences = (v: PromptDraft, references: PromptReference[], mode = v.mode): PromptDraft =>
  mode === "video" ? { ...v, video: { ...v.video, references } } : { ...v, references };

function withClipShape(value: PromptDraft, reference: PromptReference): PromptDraft {
  if (!catalog?.video || reference.kind !== "video" || !reference.durationMs) return value;
  const model = videoModelOf(catalog.video, value.video.modelId);
  if (!model) return value;
  const others = value.video.references.filter((r) => r.kind === "video" && r.id !== reference.id);
  const duration = durationForClip(model, reference.durationMs, others.reduce((s, r) => s + (r.durationMs ?? 0), 0));
  const aspect = others.length === 0 ? aspectForClip(model, value.video.resolution, { width: reference.width ?? 0, height: reference.height ?? 0 }) : null;
  return { ...value, video: { ...value.video, ...(duration === null ? {} : { duration }), ...(aspect === null ? {} : { aspect }) } };
}

async function refreshReferences(id: string) {
  const { first: f0, last: l0 } = draft.video.frames;
  const asked = [...draft.references, ...draft.video.references, f0, l0].flatMap((r) => (r ? [r.id] : []));
  if (asked.length === 0) return;
  const answer = await api<ReferenceLookupResponse>("/api/references/lookup", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [...new Set(asked)] }),
  }).catch(() => null);
  if (!answer || id !== userId) return;
  const fresh = new Map(answer.items.map((r) => [r.id, r]));
  const renew = (r: PromptReference) => {
    if (!asked.includes(r.id)) return r;
    const item = fresh.get(r.id);
    if (!item) return null;
    return {
      ...r,
      kind: item.kind,
      thumbUrl: item.thumbUrl ?? null,
      width: item.width,
      height: item.height,
      ...(typeof item.bytes === "number" ? { bytes: item.bytes } : {}),
      ...(item.kind !== "image" && typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
    };
  };
  const keep = (refs: PromptReference[]) => refs.flatMap((r) => renew(r) ?? []);
  const first = draft.video.frames.first ? (renew(draft.video.frames.first) ?? undefined) : undefined;
  const last = draft.video.frames.last ? (renew(draft.video.frames.last) ?? undefined) : undefined;
  set({
    ...draft,
    references: keep(draft.references),
    video: { ...draft.video, references: keep(draft.video.references), frames: { ...(first ? { first } : {}), ...(last ? { last } : {}) } },
  });
}

export const promptBar = {
  get: (): PromptState => view,
  subscribe(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); },
  setUser(id: string) {
    if (id === userId) return;
    writeStored(SHARED_DRAFT_KEY, null);
    userId = id;
    set(readDraft(id));
    void refreshReferences(id);
  },
  setCatalog(next: StudioCatalog) {
    if (catalog === next) return;
    catalog = next;
    const hasImg = next.models.length > 0;
    const hasVid = hasWorkingVideoModel(next.video, next.markup);
    let nextDraft = draft;
    if (nextDraft.mode === "image" && !hasImg && hasVid) nextDraft = { ...nextDraft, mode: "video" };
    else if (nextDraft.mode === "video" && !hasVid && hasImg) nextDraft = { ...nextDraft, mode: "image" };
    const fitted = fitToCatalog(nextDraft, next);
    if (JSON.stringify(fitted) !== JSON.stringify(draft)) set(fitted);
  },
  imageModel: (): PublicModel | null => catalog?.models.find((m) => m.id === draft.modelId) ?? null,
  videoModel: (): VideoModel | null => (catalog?.video ? (videoModelOf(catalog.video, draft.video.modelId) ?? null) : null),
  setPrompt(prompt: string) { set({ ...draft, prompt }); },
  setMode(mode: PromptMode) { if (mode !== draft.mode) set({ ...draft, mode }); },
  setSettings(patch: Partial<PromptSettings>, known: PublicCatalog) {
    set({ ...draft, quality: undefined, background: undefined, ...withSettings(draft, patch, known) });
  },
  setVideoSettings(patch: Partial<VideoSettings>, known: StudioCatalog & { video: PublicVideoCatalog }) {
    set({ ...draft, video: fitVideo(draft.video, patch, known.video, known.markup) });
  },
  fillFrom(gen: Pick<GenerationDetails, "prompt" | "modelId" | "params" | "count" | "references"> & { frames?: GenerationDetails["frames"] }) {
    const { params } = gen;
    const prompt = canonicalToDraft(gen.prompt, mentionRefsOf(gen.references));
    if (params.kind === "video") {
      set({
        ...draft, prompt, mode: "video",
        video: {
          modelId: gen.modelId, duration: params.duration, resolution: params.resolution, aspect: params.aspect,
          sound: params.sound !== "off", count: gen.count, references: gen.references,
          frames: { ...(gen.frames?.first ? { first: gen.frames.first } : {}), ...(gen.frames?.last ? { last: gen.frames.last } : {}) },
        },
      });
      return;
    }
    set({
      ...draft, prompt, mode: "image", modelId: gen.modelId,
      quality: params.quality, background: params.background,
      resolution: params.resolution, aspect: params.aspect, count: gen.count, references: gen.references,
    });
  },
  addReference(reference: PromptReference, mode: PromptMode = draft.mode) {
    const references = mode === "video" ? draft.video.references : draft.references;
    if (references.some((r) => r.id === reference.id)) return;
    const prompt = adoptOrphanMentions(draft.prompt, reference, [...draft.references, ...draft.video.references]);
    const next = { ...withReferences(draft, [...references, reference], mode), prompt };
    set(mode === "video" ? withClipShape(next, reference) : next);
  },
  removeReference(id: string) { set(withReferences(draft, view.references.filter((r) => r.id !== id))); },
  setFrame(slot: "first" | "last", reference: PromptReference) {
    set({ ...draft, video: { ...draft.video, frames: { ...draft.video.frames, [slot]: reference } } });
  },
  clearFrame(slot: "first" | "last") {
    const { [slot]: _removed, ...frames } = draft.video.frames;
    set({ ...draft, video: { ...draft.video, frames } });
  },
};

export const usePromptBar = (): PromptState => useSyncExternalStore(promptBar.subscribe, promptBar.get, promptBar.get);
