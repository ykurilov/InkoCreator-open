import { imagePriceTable, MODELS, type CatalogModel } from "@shared/catalog";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import type { PriceTable } from "@shared/price-calc";
import { videoCatalogFor } from "@shared/video-models";
import type { VideoModel } from "@shared/video-types";
import { ELEVENLABS_MCP_VIDEO_MODELS, type ElevenLabsVideoModel } from "../providers/elevenlabs-mcp/models.ts";
import { imageRoute, videoRoute, type ProviderAccess } from "./provider-choice.ts";

export type ProviderCatalog = { models: CatalogModel[]; priceTable: PriceTable; video: VideoModel[] };

function build(access: ProviderAccess): ProviderCatalog {
  if (!access.fake && !access.elevenlabs) {
    return { models: [], priceTable: { version: ELEVENLABS_PRICES.version, models: {} }, video: [] };
  }
  const prices = access.elevenlabs?.prices ?? ELEVENLABS_PRICES;
  const models = MODELS.filter((m) => imageRoute(access, { modelId: m.id }) !== null);
  const priceTable = imagePriceTable(prices, models);
  const video = videoCatalogFor(prices).filter((m) => videoRoute(access, m.id) !== null);
  return { models, priceTable, video };
}

const CATALOG_CACHE_MAX = 200;
const cache = new Map<string, ProviderCatalog>();

export function providerCatalog(access: ProviderAccess): ProviderCatalog {
  const key = JSON.stringify([access.fake ?? false, Boolean(access.elevenlabs), access.elevenlabs?.prices.version ?? null]);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const catalog = build(access);
  if (cache.size >= CATALOG_CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, catalog);
  return catalog;
}

export const videoModelFor = (access: ProviderAccess, modelId: string): VideoModel | undefined =>
  providerCatalog(access).video.find((m) => m.id === modelId);

export const mcpVideoMeta = (modelId: string): ElevenLabsVideoModel | undefined =>
  ELEVENLABS_MCP_VIDEO_MODELS[modelId];
