import { z } from "zod";

// Лимит одной операции на клиента в кредитах студии.
export const MAX_GRANT = 10_000_000;
export const MAX_SPLIT_CREDITS = 2 * MAX_GRANT;

// Общие схемы API: ошибка, курсор, пользователь сессии и переиспользуемые поля Zod.

export const errorCodes = [
  "unauthenticated", "invalid_credentials", "too_many_attempts", "access_blocked", "access_expired",
  "forbidden", "not_found", "invalid", "insufficient_credits", "price_changed", "idempotency_conflict",
  "conflict", "too_large", "unsupported_type", "rate_limited", "active_limit", "uploads_full",
  "not_implemented", "unavailable", "internal", "mask_limit", "mask_failed", "not_image",
  "no_key_set", "key_set_disabled", "key_set_unavailable", "invalid_key", "no_face", "video_expired",
  "earlier_deleted", "in_progress",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export const apiErrorSchema = z
  .object({
    error: z.string(),
    message: z.string(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  })
  .loose();
export type ApiError = z.infer<typeof apiErrorSchema>;

export { joinReasons } from "../join-reasons.ts";

export const cursorSchema = z.string().min(1).max(200);
export const pageQuerySchema = z.object({
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

export const userRoleSchema = z.enum(["user", "admin"]);
export type UserRole = z.infer<typeof userRoleSchema>;

export const sessionUserSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  role: userRoleSchema,
  mcpEnabled: z.boolean().default(false),
});
export type SessionUser = z.infer<typeof sessionUserSchema>;

export function hasMcpAccess(user: { role: UserRole; mcpEnabled?: boolean }): boolean {
  return user.role === "admin" || Boolean(user.mcpEnabled);
}

export const nullishTrimmed = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const nullishIsoDate = () => z.iso.datetime({ offset: true }).nullish().transform((v) => (v ? new Date(v) : null));
export const upscaleLevelSchema = z.enum(["2K", "4K", "8K"]);
