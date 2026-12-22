import { z } from "zod";

export const referenceSourceSchema = z.enum(["upload", "result", "video_frame"]);
export type ReferenceSource = z.infer<typeof referenceSourceSchema>;
export const referenceKindSchema = z.enum(["image", "video", "audio"]);
export type ReferenceKind = z.infer<typeof referenceKindSchema>;

export const referenceSchema = z.object({
  id: z.uuid(),
  kind: referenceKindSchema,
  thumbUrl: z.string().nullable(),
  width: z.number().int(),
  height: z.number().int(),
  durationMs: z.number().int().nullable(),
  bytes: z.number().int().nullable(),
  source: referenceSourceSchema,
});
export type Reference = z.infer<typeof referenceSchema>;

export const fromResultRequestSchema = z.object({ resultId: z.uuid(), frame: z.literal("last").optional() });
export type FromResultRequest = z.infer<typeof fromResultRequestSchema>;

export const uploadedReferenceSchema = referenceSchema.extend({ createdAt: z.string(), characterSheet: z.boolean() });
export type UploadedReference = z.infer<typeof uploadedReferenceSchema>;

export const uploadedReferencesPageSchema = z.object({ items: z.array(uploadedReferenceSchema), nextCursor: z.string().nullable() });
export type UploadedReferencesPage = z.infer<typeof uploadedReferencesPageSchema>;

export const uploadedReferencesQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

export const REFERENCES_PER_REMOVAL = 100;
export const referenceIdsRequestSchema = z.object({ ids: z.array(z.uuid()).min(1).max(REFERENCES_PER_REMOVAL) });
export type ReferenceIdsRequest = z.infer<typeof referenceIdsRequestSchema>;

export const removeReferencesResponseSchema = z.object({ removed: z.array(z.uuid()) });
export type RemoveReferencesResponse = z.infer<typeof removeReferencesResponseSchema>;
export const referenceLookupResponseSchema = z.object({ items: z.array(referenceSchema) });
export type ReferenceLookupResponse = z.infer<typeof referenceLookupResponseSchema>;
export const restoreReferencesResponseSchema = z.object({ restored: z.array(z.uuid()) });
export type RestoreReferencesResponse = z.infer<typeof restoreReferencesResponseSchema>;
