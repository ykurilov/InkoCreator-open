import { z } from "zod";
import { upscaleLevelSchema } from "./common.ts";
import { FEED_TABS, VIDEO_EXPIRED_MESSAGE } from "./payloads.ts";

export { VIDEO_EXPIRED_MESSAGE };
export const resultStatusSchema = z.enum(["pending", "ready", "failed"]);

const feedItemBase = {
  id: z.uuid(),
  generationId: z.uuid(),
  status: resultStatusSchema,
  width: z.number().int(),
  height: z.number().int(),
  thumbhash: z.string().nullable(),
  thumbUrl: z.string().nullable(),
  previewUrl: z.string().nullable(),
  middleUrl: z.string().optional(),
  isFavorite: z.boolean(),
  modelId: z.string(),
  prompt: z.string(),
  failure: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.string(),
};

export const imageFeedItemSchema = z.object({
  ...feedItemBase,
  kind: z.literal("image"),
  originalFormat: z.enum(["png", "jpeg", "webp", "svg", "gif"]).optional(),
  svgUrl: z.string().optional(),
  transparent: z.literal(true).optional(),
  animated: z.literal(true).optional(),
  upscale: z.object({ factor: z.number().int(), level: upscaleLevelSchema.optional(), upscalerId: z.string(), sourceResultId: z.uuid().nullable() }).optional(),
  brushEdit: z.literal(true).optional(),
});
export type ImageFeedItem = z.infer<typeof imageFeedItemSchema>;

export const videoFeedItemSchema = z.object({
  ...feedItemBase,
  kind: z.literal("video"),
  durationMs: z.number().int().nullable(),
  hasAudio: z.boolean().nullable(),
  clipUrl: z.string().nullable(),
  videoUrl: z.string().nullable(),
  lastFrameReady: z.boolean(),
  fileExpired: z.boolean().default(false),
  videoExpiresAt: z.string().nullable().default(null),
});
export type VideoFeedItem = z.infer<typeof videoFeedItemSchema>;

export const feedItemSchema = z.discriminatedUnion("kind", [imageFeedItemSchema, videoFeedItemSchema]);
export type FeedItem = z.infer<typeof feedItemSchema>;

export const feedTabSchema = z.enum(FEED_TABS);
export type FeedTab = z.infer<typeof feedTabSchema>;
export const feedPageSchema = z.object({ items: z.array(feedItemSchema), nextCursor: z.string().nullable() });
export type FeedPage = z.infer<typeof feedPageSchema>;

export const feedCountsSchema = z.object({ all: z.number().int(), images: z.number().int(), videos: z.number().int(), favorites: z.number().int() });
export type FeedCounts = z.infer<typeof feedCountsSchema>;

export const favoriteResponseSchema = z.object({ isFavorite: z.boolean() });
export type FavoriteResponse = z.infer<typeof favoriteResponseSchema>;
export const deleteResultResponseSchema = z.object({ deleted: z.literal(true) });
export type DeleteResultResponse = z.infer<typeof deleteResultResponseSchema>;
export const neighborsQuerySchema = z.object({ tab: feedTabSchema.default("all") });
export const resultNeighborsSchema = z.object({ prev: feedItemSchema.nullable(), next: feedItemSchema.nullable() });
export type ResultNeighbors = z.infer<typeof resultNeighborsSchema>;
