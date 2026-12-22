import { imagePriceTable } from "@shared/catalog";
import { priceOf } from "@shared/pricing";
import type { LaunchRequest, VideoLaunchRequest } from "@shared/api/generations";
import { planVideo, type FrameInput } from "@shared/video-plan";
import { videoModelById, videoPricing } from "@shared/video-models";

/** Тело POST /api/generations с честной ценой: по умолчанию Flare, «Черновик», 1K, 1:1. */
export function launchBody(patch: Partial<LaunchRequest> = {}, markup = 1): LaunchRequest {
  const body: LaunchRequest = {
    clientId: crypto.randomUUID(),
    prompt: "яблоко на столе",
    modelId: "gpt-image-2.5-flare",
    quality: "low",
    resolution: "1K",
    aspect: "1:1",
    count: 2,
    referenceIds: [],
    expectedPrice: 0,
    ...patch,
  };
  if (patch.expectedPrice === undefined) body.expectedPrice = priceTotal(body, markup);
  return body;
}

const DEFAULT_PRICE_TABLE = imagePriceTable();

export function pricePerImage(body: LaunchRequest, markup = 1): number {
  return priceOf(
    {
      model: body.modelId,
      quality: body.quality,
      resolution: body.resolution,
      aspect: body.aspect,
      referenceCount: body.referenceIds?.length ?? 0,
    },
    markup,
    DEFAULT_PRICE_TABLE,
  );
}

export const priceTotal = (body: LaunchRequest, markup = 1) => pricePerImage(body, markup) * body.count;

export const jsonRequest = (headers: Record<string, string>, body: unknown) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Тело запуска видео с честной ценой planVideo: по умолчанию MiniMax H3 Fast, 480p, 9:16, 5 с, один вариант. */
export function videoLaunchBody(
  patch: Partial<VideoLaunchRequest> = {},
  frames: { first?: FrameInput; last?: FrameInput; references?: FrameInput[] } = {},
  markup = 1,
): VideoLaunchRequest {
  const body: VideoLaunchRequest = {
    kind: "video",
    clientId: crypto.randomUUID(),
    prompt: "волна накатывает на берег",
    modelId: "minimax-h3",
    duration: 5,
    resolution: "480p",
    aspect: "9:16",
    count: 1,
    referenceIds: [],
    expectedPrice: 0,
    ...patch,
  };
  if (patch.expectedPrice === undefined) body.expectedPrice = videoPlanOf(body, frames, markup).price.total;
  return body;
}

/** planVideo для тела запуска: кадры и референсы с размерами, как их знает сервер. */
export function videoPlanOf(
  body: VideoLaunchRequest,
  frames: { first?: FrameInput; last?: FrameInput; references?: FrameInput[] } = {},
  markup = 1,
) {
  return planVideo(
    videoModelById(body.modelId)!,
    {
      frames: { first: frames.first, last: frames.last },
      references: frames.references ?? [],
      duration: body.duration,
      resolution: body.resolution,
      aspect: body.aspect,
      sound: body.sound,
      count: body.count,
    },
    videoPricing(markup),
  );
}
