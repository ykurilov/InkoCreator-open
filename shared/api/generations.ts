import { z } from "zod";
import { LEGACY_COLOR_CONTROLS } from "../photo-edit/legacy-color.ts";
import { MAX_PROMPT_LENGTH } from "../prompt-length.ts";
import { upscaleLevelSchema } from "./common.ts";
import { editRecipeSchema } from "./edit-recipe.ts";
import { feedItemSchema } from "./feed.ts";
import { referenceKindSchema, referenceSourceSchema } from "./references.ts";

export { MAX_PROMPT_LENGTH } from "../prompt-length.ts";

export const generationStatusSchema = z.enum(["queued", "submitting", "running", "completed", "partial", "failed"]);
export type GenerationStatus = z.infer<typeof generationStatusSchema>;
export const imageBackgroundSchema = z.enum(["transparent"]);
export const generationKindSchema = z.enum(["image", "video"]);

const promptText = z.string().trim().max(MAX_PROMPT_LENGTH, `Не длиннее ${MAX_PROMPT_LENGTH} символов`);
const launchCommon = {
  prompt: promptText.min(1, "Напишите, что нарисовать"),
  modelId: z.string().min(1),
  resolution: z.string().min(1),
  aspect: z.string().min(1),
  referenceIds: z.array(z.uuid()).max(100).default([]),
};
const launchIdentity = { clientId: z.uuid(), expectedPrice: z.number().int().nonnegative() };

const imageDraftFields = {
  ...launchCommon,
  quality: z.string().optional(),
  background: imageBackgroundSchema.optional(),
  count: z.number().int(),
};
const imageLaunchFields = { ...imageDraftFields, ...launchIdentity };

export const imageLaunchRequestSchema = z.object({ ...imageLaunchFields, kind: z.literal("image").optional() });
export type LaunchRequest = z.input<typeof imageLaunchRequestSchema>;
export type LaunchInput = z.output<typeof imageLaunchRequestSchema>;

const videoDraftFields = {
  ...launchCommon,
  prompt: promptText,
  kind: z.literal("video"),
  duration: z.number().int().positive(),
  count: z.number().int().min(1).max(4),
  sound: z.boolean().optional(),
  firstFrameId: z.uuid().optional(),
  lastFrameId: z.uuid().optional(),
};
const lastFrameNeedsFirst = (b: { firstFrameId?: string; lastFrameId?: string }) => b.lastFrameId === undefined || b.firstFrameId !== undefined;
const lastFrameNeedsFirstIssue = { path: ["lastFrameId"], message: "Последний кадр нужен вместе с первым" };

export const videoLaunchRequestSchema = z.object({ ...videoDraftFields, ...launchIdentity }).refine(lastFrameNeedsFirst, lastFrameNeedsFirstIssue);
export type VideoLaunchRequest = z.input<typeof videoLaunchRequestSchema>;
export type VideoLaunchInput = z.output<typeof videoLaunchRequestSchema>;

const imageByDefault = (body: unknown) =>
  typeof body === "object" && body !== null && !Array.isArray(body) && !("kind" in body) ? { ...body, kind: "image" } : body;

export const launchRequestSchema = z.preprocess(
  imageByDefault,
  z.discriminatedUnion("kind", [z.object({ ...imageLaunchFields, kind: z.literal("image") }), videoLaunchRequestSchema]),
);
export type LaunchBody = LaunchRequest | VideoLaunchRequest;
export type LaunchBodyInput = z.output<typeof launchRequestSchema>;

export const launchDraftSchema = z.preprocess(
  imageByDefault,
  z.discriminatedUnion("kind", [
    z.object({ ...imageDraftFields, kind: z.literal("image") }),
    z.object(videoDraftFields).refine(lastFrameNeedsFirst, lastFrameNeedsFirstIssue),
  ]),
);
export type LaunchDraft = z.input<typeof launchDraftSchema>;
export type LaunchDraftInput = z.output<typeof launchDraftSchema>;

export const generationErrorSchema = z.object({ code: z.string(), message: z.string() });
export type GenerationError = z.infer<typeof generationErrorSchema>;

export const launchResponseSchema = z.object({
  generation: z.object({ id: z.uuid(), status: generationStatusSchema, priceTotal: z.number().int(), createdAt: z.string() }),
  results: z.array(feedItemSchema),
  balance: z.number().int(),
});
export type LaunchResponse = z.infer<typeof launchResponseSchema>;

export const imageParamsSchema = z.object({
  kind: z.literal("image").optional(),
  quality: z.string().optional(),
  format: z.enum(["svg", "gif"]).optional(),
  background: imageBackgroundSchema.optional(),
  webSearch: z.literal(true).optional(),
  resolution: z.string(),
  aspect: z.string(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  upscale: z.object({ factor: z.number().int(), level: upscaleLevelSchema.optional(), steps: z.array(upscaleLevelSchema).optional() }).optional(),
  crop: z.object({ left: z.number().int(), top: z.number().int(), width: z.number().int(), height: z.number().int() }).optional(),
  color: z.partialRecord(z.enum(LEGACY_COLOR_CONTROLS.map((c) => c.id) as [string, ...string[]]), z.number().int()).optional(),
  recipe: editRecipeSchema.optional(),
});

export const videoParamsSchema = z.object({
  kind: z.literal("video"),
  mode: z.string(),
  duration: z.number().int(),
  resolution: z.string(),
  aspect: z.string(),
  sound: z.enum(["on", "off", "always"]),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  quality: z.undefined().optional(),
});

export const generationParamsSchema = z.union([videoParamsSchema, imageParamsSchema]);

export const generationReferenceSchema = z.object({
  id: z.uuid(),
  kind: referenceKindSchema,
  thumbUrl: z.string().nullable(),
  source: referenceSourceSchema,
  width: z.number().int(),
  height: z.number().int(),
  durationMs: z.number().int().nullable(),
  bytes: z.number().int().nullable(),
});
export type GenerationReference = z.infer<typeof generationReferenceSchema>;

export const generationFrameSchema = generationReferenceSchema;
export type GenerationFrame = z.infer<typeof generationFrameSchema>;
export const generationFramesSchema = z.object({ first: generationFrameSchema.nullable(), last: generationFrameSchema.nullable() });
export type GenerationFrames = z.infer<typeof generationFramesSchema>;

const sourceLinkSchema = z.object({ sourceResultId: z.uuid().nullable(), source: feedItemSchema.nullable() }).optional();

export const generationDetailsSchema = z.object({
  id: z.uuid(),
  kind: generationKindSchema,
  status: generationStatusSchema,
  prompt: z.string(),
  modelId: z.string(),
  params: generationParamsSchema,
  count: z.number().int(),
  priceTotal: z.number().int(),
  refunded: z.number().int(),
  actualPrices: z.record(z.string(), z.number().int()).optional(),
  createdAt: z.string(),
  error: generationErrorSchema.nullable(),
  frames: generationFramesSchema.optional(),
  references: z.array(generationReferenceSchema),
  results: z.array(feedItemSchema),
  upscale: z.object({ factor: z.number().int(), level: upscaleLevelSchema.optional(), upscalerId: z.string(), sourceResultId: z.uuid().nullable(), source: feedItemSchema.nullable() }).optional(),
  crop: sourceLinkSchema,
  color: sourceLinkSchema,
  layers: sourceLinkSchema,
  background: sourceLinkSchema,
  upscales: z.array(feedItemSchema).default([]),
});
export type GenerationDetails = z.infer<typeof generationDetailsSchema>;
