import { z } from "zod";

export const MASK_AREAS = ["sky"] as const;
export type MaskArea = (typeof MASK_AREAS)[number];

export const imageMaskRequestSchema = z
  .object({ sourceResultId: z.uuid().optional(), referenceId: z.uuid().optional(), area: z.enum(MASK_AREAS) })
  .refine((b) => Boolean(b.sourceResultId) !== Boolean(b.referenceId), { message: "Нужно ровно одно: sourceResultId или referenceId" });
export type ImageMaskRequest = z.infer<typeof imageMaskRequestSchema>;

export const imageMaskSchema = z.object({
  id: z.uuid(),
  area: z.enum(MASK_AREAS),
  status: z.enum(["ready", "empty"]),
  share: z.number().min(0).max(1),
  url: z.string().nullable(),
  width: z.number().int(),
  height: z.number().int(),
});
export type ImageMask = z.infer<typeof imageMaskSchema>;
export const imageMaskResponseSchema = z.object({ mask: imageMaskSchema });
export type ImageMaskResponse = z.infer<typeof imageMaskResponseSchema>;
