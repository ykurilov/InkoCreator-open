import type { ReactNode } from "react";
import { ClockIcon, CropIcon, FrameCornersIcon, SpeakerHighIcon, SpeakerSlashIcon, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { planVideo, type VideoPlan } from "@shared/video-plan";
import type { DroppedReasons } from "@shared/video-dropped";
import type { VideoPricing } from "@shared/video-pricing";
import type { VideoModel } from "@shared/video-types";
import { Credits } from "@/app/BalanceChip";
import type { VideoSettings } from "./store";
import { tryVideoPatchPlan, type VideoCatalog, type VideoDraft } from "./video-draft";

export { droppedReasons, type DroppedReasons } from "@shared/video-dropped";
export type ParamOption = { value: string; label: string; caption?: ReactNode; meta?: ReactNode; unavailable?: string };
export type ParamGroup = {
  title: string; icon: PhosphorIcon; width: number; current: string; value: string | undefined;
  onChange: (value: string) => void; options: ParamOption[]; iconOnly?: boolean; toggle?: boolean; shapes?: boolean;
};

export const perVariant = (price: number | null, upTo?: boolean): ReactNode =>
  price === null ? undefined : (<><Credits value={price} size={12} upTo={upTo} /><span className="per-variant"> за вариант</span></>);

const durationsOf = (options: VideoPlan["options"]): number[] =>
  Array.isArray(options.durations)
    ? options.durations
    : Array.from({ length: options.durations.max - options.durations.min + 1 }, (_, i) => (options.durations as { min: number }).min + i);

export function lowestVideoPrice(model: VideoModel, pricing: VideoPricing): { price: number; duration: number } | null {
  const plans: VideoPlan[] = [];
  for (const r of model.resolutions) {
    for (const sound of [false, true]) {
      try {
        plans.push(planVideo(model, { frames: {}, references: [], resolution: r.id, sound, count: 1 }, pricing));
      } catch {
        // Ставка для этой комбинации может отсутствовать при неполном админском переопределении.
      }
    }
  }
  if (plans.length === 0) return null;
  const cheapest = plans.reduce((best, p) => (p.price.perVariant < best.price.perVariant ? p : best));
  return { price: cheapest.price.perVariant, duration: cheapest.chosen.duration };
}

export function videoModelOptions(models: VideoModel[], pricing: VideoPricing): ParamOption[] {
  return models.map((model) => {
    const lowest = lowestVideoPrice(model, pricing);
    return {
      value: model.id,
      label: model.name,
      caption: model.note,
      ...(lowest ? { meta: <>от <Credits value={lowest.price} size={12} /> · {lowest.duration} с</> } : {}),
    };
  });
}

export function videoParamGroups(video: VideoDraft, catalog: VideoCatalog, plan: VideoPlan, change: (patch: Partial<VideoSettings>) => void): ParamGroup[] {
  const priceWith = (patch: Partial<VideoSettings>) => tryVideoPatchPlan(video, catalog, plan, patch)?.price.perVariant ?? null;
  const hasFirstFrame = plan.send.first !== undefined;
  const durationOptions = plan.options.durationFromVideo
    ? [{ value: String(plan.chosen.duration), label: `${plan.chosen.duration} с`, caption: "По видео" }]
    : durationsOf(plan.options).flatMap((d) => {
        const price = priceWith({ duration: d });
        return price === null ? [] : [{ value: String(d), label: `${d} с`, caption: perVariant(price) }];
      });
  const resolutionOptions = plan.options.resolutions.flatMap((r) => {
    const price = priceWith({ resolution: r });
    return price === null ? [] : [{ value: r, label: r, caption: perVariant(price) }];
  });
  const groups: ParamGroup[] = [
    {
      title: "Длительность", icon: ClockIcon, width: 200, current: `${plan.chosen.duration} с`, value: String(plan.chosen.duration),
      onChange: (v) => change({ duration: Number(v) }),
      options: durationOptions,
    },
    {
      title: "Разрешение", icon: FrameCornersIcon, width: 220, current: plan.chosen.resolution, value: plan.chosen.resolution,
      onChange: (resolution) => change({ resolution }),
      options: resolutionOptions,
    },
    {
      title: "Пропорции", icon: CropIcon, width: 300, current: hasFirstFrame ? "По кадру" : plan.chosen.aspect, shapes: true, value: plan.chosen.aspect,
      onChange: (aspect) => change({ aspect }),
      options: hasFirstFrame
        ? [{ value: plan.chosen.aspect, label: "По кадру", caption: `Ближайшие: ${plan.chosen.aspect}` }]
        : plan.options.aspects.map((a) => ({ value: a, label: a })),
    },
  ];
  if (plan.options.soundToggle) {
    const soundOptions = ([
      { value: "on", label: "Со звуком", sound: true },
      { value: "off", label: "Без звука", sound: false },
    ] as const).flatMap(({ value, label, sound }) => {
      const price = priceWith({ sound });
      return price === null ? [] : [{ value, label, caption: perVariant(price) }];
    });
    if (soundOptions.length >= 2) {
      const on = plan.chosen.sound === "on";
      groups.push({
        title: "Звук", icon: on ? SpeakerHighIcon : SpeakerSlashIcon, width: 200, current: on ? "Звук" : "Без звука",
        value: on ? "on" : "off", onChange: (v) => change({ sound: v === "on" }), toggle: true, iconOnly: true,
        options: soundOptions,
      });
    }
  }
  return groups;
}

const ISSUE_WORDS: Record<VideoPlan["issues"][number]["rule"], string> = {
  min_side: "слишком маленький", ratio: "слишком вытянутый", too_large: "слишком большой",
  too_short: "слишком короткое", too_long: "слишком длинное", too_heavy: "слишком тяжёлое",
};

export function frameIssueMessage(plan: VideoPlan, modelName: string, videoIds: ReadonlySet<string> = new Set()): string | null {
  const issue = plan.issues[0];
  if (!issue) return null;
  const video = videoIds.has(issue.id);
  const what = issue.what === "first" ? "Первый кадр" : issue.what === "last" ? "Последний кадр" : video ? "Видео" : "Референс";
  const word = ISSUE_WORDS[issue.rule];
  return `${what} ${video ? word.replace(/(ий|ый|ой)$/, "ое") : word} для ${modelName}`;
}

export const notSentCount = (d: DroppedReasons): number =>
  Number(d.first !== undefined) + Number(d.last !== undefined) + Object.keys(d.references).length;

export function notSentNote(d: DroppedReasons): string | null {
  const reasons = [...new Set([d.first, d.last, ...Object.values(d.references)].filter((r): r is string => r !== undefined))];
  return reasons.length === 0 ? null : `Помеченное не уйдёт. ${reasons.join(". ")}.`;
}
