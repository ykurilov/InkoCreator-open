import type { DroppedReason, VideoPlan } from "./video-plan.ts";

export type DroppedReasons = { first?: string; last?: string; references: Record<string, string> };

const REASON_TEMPLATES: Record<Exclude<DroppedReason, "over_limit">, (model: string) => string> = {
  no_frames: (m) => `${m} не принимает кадры`,
  no_last_frame: (m) => `${m} не принимает последний кадр`,
  last_without_first: () => "Последний кадр нужен вместе с первым",
  no_references: (m) => `${m} не принимает референсы`,
  no_video_references: (m) => `${m} не берёт видео в референсы`,
  no_audio_references: (m) => `${m} не берёт аудио`,
  frames_without_references: (m) => `${m} не сочетает кадры и референсы: уйдут только кадры`,
  videos_too_long: (m) => `${m}: видео вместе слишком длинные`,
  videos_too_heavy: (m) => `${m}: файлы вместе слишком тяжёлые`,
  audios_too_long: (m) => `${m}: аудио вместе слишком длинные`,
  video_needs_image: (m) => `${m} берёт видео только вместе с картинкой`,
  image_needs_video: (m) => `${m} берёт картинку только вместе с видео`,
};

export function droppedReasons(
  plan: Pick<VideoPlan, "dropped" | "send">,
  modelName: string,
  videoIds: ReadonlySet<string> = new Set(),
  audioIds: ReadonlySet<string> = new Set(),
): DroppedReasons {
  const videos = plan.send.references.filter((id) => videoIds.has(id)).length;
  const audios = plan.send.references.filter((id) => audioIds.has(id)).length;
  const images = plan.send.references.length - videos - audios;
  const result: DroppedReasons = { references: {} };
  for (const item of plan.dropped) {
    const text =
      item.reason === "over_limit"
        ? audioIds.has(item.id)
          ? `${modelName}: не больше ${audios} аудио`
          : videoIds.has(item.id)
            ? `${modelName}: не больше ${videos} видео`
            : `${modelName}: не больше ${images} референсов`
        : REASON_TEMPLATES[item.reason](modelName);
    if (item.what === "reference") result.references[item.id] = text;
    else result[item.what] = text;
  }
  return result;
}
