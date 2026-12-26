import { z } from "zod";
import { currencies, MAX_RATE, validCreditScale } from "../credit-display.ts";
import { emailSchema, newPasswordSchema } from "./auth.ts";
import { MAX_GRANT, nullishIsoDate, nullishTrimmed, pageQuerySchema, userRoleSchema } from "./common.ts";
import { priceMarkupSchema } from "./key-sets.ts";

// Схемы адресов «Админ» (только для роли admin).

const creditScaleSchema = z.number().min(0.000001).max(MAX_RATE).refine(validCreditScale);
const currencySchema = z.enum(currencies);
const hasRate = (v: { creditCurrency?: string | null; creditScale?: number | null }) =>
  !v.creditCurrency || v.creditScale != null;

export const userAccessSchema = z.enum(["invited", "active", "blocked"]);
export type UserAccess = z.infer<typeof userAccessSchema>;

export const adminUserSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  access: userAccessSchema,
  role: userRoleSchema,
  balance: z.number().int(),
  expiring: z.object({ amount: z.number().int().nonnegative(), expiresAt: z.string().nullable() }),
  accessUntil: z.string().nullable(),
  hasPassword: z.boolean(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  keySetId: z.uuid().nullable(),
  priceMarkup: z.number().nullable(),
  creditCurrency: currencySchema.nullish(),
  creditScale: creditScaleSchema.nullish(),
  mcpEnabled: z.boolean(),
});
export type AdminUser = z.infer<typeof adminUserSchema>;
export type ListUsersResponse = { users: AdminUser[]; total: number; limit: number; offset?: number };

export { MAX_GRANT };

export const grantBodySchema = z.object({
  expectedRate: z.object({ currency: currencySchema, rate: creditScaleSchema }).optional(),
  amount: z.number().int().min(1).max(MAX_GRANT),
  reason: nullishTrimmed(500),
  clientId: z.uuid(),
  expiresAt: nullishIsoDate(),
});
export type GrantBody = z.input<typeof grantBodySchema>;

export const debitBodySchema = grantBodySchema.omit({ expiresAt: true, expectedRate: true });
export type DebitBody = z.input<typeof debitBodySchema>;

export const createUserBodySchema = z.object({
  email: emailSchema,
  password: newPasswordSchema,
  name: nullishTrimmed(200),
  keySetId: z.uuid().nullish(),
  priceMarkup: priceMarkupSchema.nullish(),
  creditCurrency: currencySchema.nullish(),
  creditScale: creditScaleSchema.nullish(),
  accessUntil: nullishIsoDate(),
  grant: grantBodySchema.nullish(),
  mcpEnabled: z.boolean().optional(),
}).refine(hasRate, "Укажите курс кредитов");
export type CreateUserBody = z.input<typeof createUserBodySchema>;
export type UserResponse = { user: AdminUser };

export const updateUserBodySchema = z
  .object({
    access: z.enum(["active", "blocked"]).optional(),
    name: z.string().trim().max(200).nullable().optional().transform((v) => (v === undefined ? undefined : v || null)),
    accessUntil: z.iso.datetime({ offset: true }).nullable().optional().transform((v) => (v === undefined ? undefined : v === null ? null : new Date(v))),
    keySetId: z.uuid().nullable().optional(),
    priceMarkup: priceMarkupSchema.nullable().optional(),
    creditCurrency: currencySchema.nullish(),
    creditScale: creditScaleSchema.nullish(),
    mcpEnabled: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), "Нечего менять");
export type UpdateUserBody = z.input<typeof updateUserBodySchema>;

export const setPasswordBodySchema = z.object({ password: newPasswordSchema });
export type SetPasswordBody = z.input<typeof setPasswordBodySchema>;

export const creditOperationSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  kind: z.enum(["grant", "debit", "charge", "refund", "expire"]),
  amount: z.number().int(),
  balanceAfter: z.number().int(),
  generationId: z.uuid().nullable(),
  variantIndex: z.number().int().nullable(),
  actorId: z.uuid().nullable(),
  reason: z.string().nullable(),
  clientId: z.uuid().nullable(),
  expiringAmount: z.number().int(),
  creditLotId: z.uuid().nullable(),
  createdAt: z.string(),
});
export type CreditOperationDto = z.infer<typeof creditOperationSchema>;
export type GrantResponse = { operation: CreditOperationDto; balance: number; repeated?: boolean };

export const operationsQuerySchema = pageQuerySchema.extend({ cursor: z.uuid().optional() });
export type OperationsPage = { items: CreditOperationDto[]; nextCursor: string | null };
