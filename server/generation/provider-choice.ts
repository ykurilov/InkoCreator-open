import { findModel } from "@shared/catalog";
import { ELEVENLABS_PRICES, type ElevenLabsPriceTable } from "@shared/elevenlabs-prices";
import { videoModelById } from "@shared/video-models";
import {
  ELEVENLABS_MCP_IMAGE_MODELS,
  ELEVENLABS_MCP_VIDEO_MODELS,
  type ElevenLabsImageModel,
  type ElevenLabsVideoModel,
} from "../providers/elevenlabs-mcp/models.ts";
import type { ProviderName } from "../providers/types.ts";

export type ProviderAccess = {
  fake?: true;
  elevenlabs?: { prices: ElevenLabsPriceTable };
};

export type LaunchTarget =
  | { kind: "image"; modelId: string }
  | { kind: "video"; modelId: string };

export const elevenLabsImageModel = (modelId: string): ElevenLabsImageModel | undefined =>
  ELEVENLABS_MCP_IMAGE_MODELS[modelId];

export const elevenLabsVideoModel = (modelId: string): ElevenLabsVideoModel | undefined =>
  ELEVENLABS_MCP_VIDEO_MODELS[modelId];

export function imageRoute(access: ProviderAccess, target: { modelId: string }): ProviderName | null {
  if (!access.fake && !access.elevenlabs) return null;
  const model = findModel(target.modelId);
  if (!model) return null;
  const el = elevenLabsImageModel(model.id);
  if (!el) return null;
  const prices = access.elevenlabs?.prices ?? ELEVENLABS_PRICES;
  return prices.images[el.elModel] ? "elevenlabs" : null;
}

export function videoRoute(access: ProviderAccess, modelId: string): ProviderName | null {
  if (!access.fake && !access.elevenlabs) return null;
  if (!videoModelById(modelId)) return null;
  const el = elevenLabsVideoModel(modelId);
  if (!el) return null;
  const prices = access.elevenlabs?.prices ?? ELEVENLABS_PRICES;
  const rates = prices.videos[el.elModel];
  return rates && rates.length > 0 ? "elevenlabs" : null;
}

export const routeForLaunch = (access: ProviderAccess, target: LaunchTarget): ProviderName | null =>
  target.kind === "image" ? imageRoute(access, target) : videoRoute(access, target.modelId);
