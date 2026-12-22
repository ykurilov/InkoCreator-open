import { z } from "zod";
import { MAX_SPLIT_CREDITS, nullishIsoDate, nullishTrimmed } from "./common.ts";

// Адреса «Админ → Ключи и цены» (только ElevenLabs MCP). Только для роли admin.

export type KeySetBoundUser = {
  id: string;
  email: string;
  name: string | null;
  access: "invited" | "active" | "blocked";
  accessUntil: string | null;
  balance: number;
  expiringBalance: number;
  expiringSettleAt: string | null;
  spentTotal: number;
  spentLast30Days: number;
};

export type AdminKeySet = {
  id: string;
  name: string;
  note: string;
  enabled: boolean;
  archived: boolean;
  elevenlabsMcpProfileId: string | null;
  elevenlabsMcpConnected: boolean;
  elevenlabsMcpConnectedAt: string | null;
  elevenlabsMcpProxyExitIp: string | null;
  elevenlabsMcpProxyCountry: string | null;
  elevenlabsMcpMaxUsers: number | null;
  elevenlabsMcpLastStatus: string | null;
  elevenlabsMcpLastError: string | null;
  elevenlabsMcpCheckedAt: string | null;
  keyUnreadable: boolean;
  users: number;
  boundUsers: KeySetBoundUser[];
  createdAt: string;
  updatedAt: string;
};

const nameField = z.string().trim().min(1, "Нужно название").max(100);
const mcpMaxUsersField = z.number().int().min(1).max(2);

export const createKeySetBodySchema = z.object({
  name: nameField,
  note: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  elevenlabsMcpMaxUsers: mcpMaxUsersField.nullable().optional(),
});
export type CreateKeySetBody = z.input<typeof createKeySetBodySchema>;

export const updateKeySetBodySchema = z
  .object({
    name: nameField.optional(),
    note: z.string().max(2000).optional(),
    enabled: z.boolean().optional(),
    elevenlabsMcpMaxUsers: mcpMaxUsersField.optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), "Нечего менять");
export type UpdateKeySetBody = z.input<typeof updateKeySetBodySchema>;

export type KeySetResponse = { keySet: AdminKeySet };
export type KeySetsResponse = { keySets: AdminKeySet[]; antidebot: { configured: boolean; vncAvailable: boolean } };

export const antidebotProfileBodySchema = z.object({
  proxy: z.string().trim().min(1, "Укажите прокси").max(1000),
  protocol: z.enum(["auto", "socks5", "http"]).default("auto"),
});
export type AntidebotProfileBody = z.input<typeof antidebotProfileBodySchema>;
export type AntidebotProfileResponse = { keySet: AdminKeySet; proxyStatus: string; exitIp: string | null; country: string | null };
export type AntidebotCheckProxyResponse = AntidebotProfileResponse & { ok: boolean; error: string | null };

export const antidebotBrowserStartBodySchema = z
  .object({ openUrl: z.url("Укажите корректный адрес страницы").optional(), forceOpenUrl: z.boolean().optional() })
  .default({});
export type AntidebotBrowserStartBody = z.input<typeof antidebotBrowserStartBodySchema>;
export type AntidebotBrowserStartResponse = { running: true; vncPath: string };
export type AntidebotBrowserStopResponse = { running: false };

export type AntidebotMcpConnectResponse = {
  status: string;
  authorizeUrl: string | null;
  expiresAt: string | null;
  openedInBrowser: boolean;
  vncPath: string;
  keySet: AdminKeySet;
};

export const antidebotMcpFinalizeBodySchema = z.object({ force: z.boolean().optional() }).default({});
export type AntidebotMcpFinalizeBody = z.input<typeof antidebotMcpFinalizeBodySchema>;

export type AntidebotMcpStatusResponse = {
  status: string;
  proxyStatus: string | null;
  exitIp: string | null;
  lastError: string | null;
  connectedInApp: boolean;
  browserStopped: boolean;
  keySet: AdminKeySet;
};
export type AntidebotMcpDisconnectResponse = { disconnected: boolean; keySet: AdminKeySet };

export const splitCreditsBodySchema = z.object({
  totalCredits: z.number().int().min(2, "Минимум 2 кредита").max(MAX_SPLIT_CREDITS),
  expiresAt: nullishIsoDate(),
  reason: nullishTrimmed(500),
  clientId: z.string().trim().min(1, "Нужен идентификатор операции").max(200),
  expectedUserIds: z.array(z.uuid()).length(2).optional(),
});
export type SplitCreditsBody = z.input<typeof splitCreditsBodySchema>;
export type SplitCreditsGrantItem = { userId: string; email: string; amount: number; balance: number; operationId: string; repeated?: boolean };
export type SplitCreditsResponse = { keySet: AdminKeySet; grants: SplitCreditsGrantItem[] };
export type DeleteKeySetResponse = { deleted: boolean; archived: boolean };
export type KeyCheckResponse = { ok: boolean; problems: { provider: "elevenlabs"; message: string }[] };

const markupField = z.number().refine((v) => v === 1, "Наценка отключена");
export const updatePricingBodySchema = z.object({ priceMarkup: markupField });
export type UpdatePricingBody = z.input<typeof updatePricingBodySchema>;
export type AdminPricing = { priceMarkup: number };

const creditsField = z.number().int().positive().max(10_000_000);
export const elevenLabsImagePriceSchema = z.object({
  credits: z.record(z.string(), z.record(z.string(), z.record(z.string(), creditsField))),
  perReferenceCredits: creditsField,
});
export const elevenLabsVideoRateSchema = z.object({
  resolution: z.string().min(1).max(20),
  sound: z.boolean().nullable(),
  creditsPerSecond: creditsField,
});

export const elevenLabsOverridesBodySchema = z.object({
  images: z.record(z.string().min(1).max(100), elevenLabsImagePriceSchema).optional(),
  videos: z.record(z.string().min(1).max(100), z.array(elevenLabsVideoRateSchema).min(1).max(50)).optional(),
});
export type ElevenLabsOverridesBody = z.input<typeof elevenLabsOverridesBodySchema>;
export type ElevenLabsPricingResponse = {
  overrides: z.infer<typeof elevenLabsOverridesBodySchema>;
  effective: {
    version: string;
    images: Record<string, z.infer<typeof elevenLabsImagePriceSchema>>;
    videos: Record<string, z.infer<typeof elevenLabsVideoRateSchema>[]>;
  };
};

export { markupField as priceMarkupSchema };
