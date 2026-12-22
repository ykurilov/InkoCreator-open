import type { VideoModel } from "@shared/video-types";
import type { VideoTask } from "../providers/types.ts";

export function videoTaskSize(
  model: VideoModel,
  params: { resolution: string; width?: number; height?: number },
  inputs: { frames: number; videos: number },
): VideoTask["size"] {
  if (inputs.videos > 0 && model.limits.videos?.noSize === true) return null;
  return { resolution: model.resolutions.find((c) => c.id === params.resolution)?.value ?? params.resolution };
}
