// Настройки приложения из переменных окружения (.env.example).
import { hostname } from "node:os";
import { z } from "zod";
import { PASSWORD_MIN_LENGTH } from "@shared/api/auth";
import type { S3Settings } from "./files/s3.ts";
import { developmentEncryptionKey, encryptionKeyFrom } from "./key-sets/crypto.ts";

export class ConfigError extends Error {}
export const DEFAULT_ELEVENLABS_MCP_CLIENT_ID = "https://vscode.dev/oauth/client-metadata.json";
const MIN_VIDEO_TIMEOUT_MS = 2_700_000;

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const pre = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankToUndefined, schema);
const optionalText = pre(z.string().optional());
const optionalUrl = pre(z.url().optional());
const posInt = (def: number) => pre(z.coerce.number().int().positive().default(def));
const httpsUrl = z.url().refine((v) => { try { return new URL(v).protocol === "https:"; } catch { return false; } }, "должен начинаться с https://");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: pre(z.string({ error: "обязательна" })),
  TEST_LOGIN: z.enum(["0", "1"]).default("0"),
  TRUST_PROXY: z.enum(["0", "1"]).default("0"),
  IMAGE_PROVIDER: z.enum(["elevenlabs", "runware", "fake"]).default("elevenlabs"),
  ANTIDEBOT_BASE_URL: optionalUrl,
  ANTIDEBOT_API_TOKEN: optionalText,
  ANTIDEBOT_VNC_URL: optionalUrl,
  ANTIDEBOT_VNC_BASIC_AUTH: optionalText,
  ELEVENLABS_MCP_URL: pre(z.url().default("https://api.elevenlabs.io/v1/mcp")),
  ELEVENLABS_MCP_CLIENT_ID: pre(httpsUrl.default(DEFAULT_ELEVENLABS_MCP_CLIENT_ID)),
  APP_ENCRYPTION_KEY: optionalText,
  FILES_DIR: pre(z.string().default("data/files")),
  FILES_URL_SECRET: pre(z.string({ error: "обязательна" }).min(32, "не короче 32 символов")),
  S3_ENDPOINT: optionalUrl, S3_REGION: optionalText, S3_BUCKET: optionalText, S3_ACCESS_KEY_ID: optionalText, S3_SECRET_ACCESS_KEY: optionalText,
  ADMIN_EMAIL: pre(z.email().optional()),
  ADMIN_PASSWORD: optionalText,
  GENERATION_TIMEOUT_MS: posInt(480_000),
  VIDEO_GENERATION_TIMEOUT_MS: pre(z.coerce.number().int().min(MIN_VIDEO_TIMEOUT_MS).default(2_700_000)),
  VIDEO_LATE_WATCH_MS: posInt(86_400_000),
  VIDEO_MAX_BYTES: posInt(524_288_000),
  VIDEO_PROCESSING_CONCURRENCY: posInt(2),
  PUBLIC_BASE_URL: optionalUrl,
  HTTPS_PROXY: optionalUrl,
  SERVE_CLIENT: z.enum(["0", "1"]).optional(),
  MAX_ACTIVE_WORKS: posInt(8),
  REFERENCE_UPLOADS_MAX_MB: posInt(1024),
  DELETED_RESULTS_RETENTION_DAYS: pre(z.coerce.number().int().min(7, "не меньше 7 дней").default(30)),
  VIDEO_RETENTION_DAYS: pre(z.coerce.number().int().min(0, "не меньше 0 дней").default(14)),
  ERROR_LOG_DIR: optionalText,
  APP_COLOR: pre(z.enum(["blue", "green"]).optional()),
  SHUTDOWN_DRAIN_MS: posInt(600_000),
  FAKE_PROVIDER_DIR: optionalText,
  FAKE_PROVIDER_DELAY_MS: pre(z.coerce.number().int().nonnegative().optional()),
  FAKE_PROVIDER_POLL_MS: pre(z.coerce.number().int().positive().optional()),
});

export type Config = {
  nodeEnv: "development" | "production" | "test";
  port: number; host: string; databaseUrl: string; testLogin: boolean; trustProxy: boolean;
  imageProvider: "elevenlabs" | "fake";
  antidebot?: { baseUrl: string; apiToken: string; vncUrl?: string; vncBasicAuth?: string; mcpUrl: string; oauthClientId: string };
  encryptionKey: Buffer;
  files: { dir: string; urlSecret: string; s3?: S3Settings };
  firstAdmin?: { email: string; password: string };
  generationTimeoutMs: number; videoGenerationTimeoutMs: number; videoLateWatchMs: number;
  videoMaxBytes: number; videoProcessingConcurrency: number;
  publicBaseUrl?: string; outboundProxyUrl?: string; serveClient: boolean;
  maxActiveWorks: number; referenceUploadsMaxBytes: number; deletedResultsRetentionDays: number;
  videoRetentionDays: number; shutdownDrainMs: number;
  errorLog?: { dir: string; instance: string };
  fakeProvider?: { dir?: string; delayMs?: number; pollMs?: number };
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const filled = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const parsed = envSchema.safeParse(filled);
  if (!parsed.success) {
    throw new ConfigError(`Неверные настройки окружения: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const e = parsed.data, problems: string[] = [];
  const imageProvider = e.IMAGE_PROVIDER === "fake" ? "fake" : "elevenlabs";
  if (e.GENERATION_TIMEOUT_MS >= e.SHUTDOWN_DRAIN_MS) problems.push("GENERATION_TIMEOUT_MS: должен быть меньше SHUTDOWN_DRAIN_MS");
  if (e.TEST_LOGIN === "1" && e.NODE_ENV !== "test") problems.push("TEST_LOGIN=1 разрешён только при NODE_ENV=test");
  if (e.NODE_ENV === "production" && imageProvider === "fake") problems.push("IMAGE_PROVIDER=fake запрещён при NODE_ENV=production");
  if ((e.ADMIN_EMAIL === undefined) !== (e.ADMIN_PASSWORD === undefined)) problems.push("ADMIN_EMAIL и ADMIN_PASSWORD: задаются вместе");
  if (e.ADMIN_PASSWORD !== undefined && e.ADMIN_PASSWORD.length < PASSWORD_MIN_LENGTH) problems.push(`ADMIN_PASSWORD: не короче ${PASSWORD_MIN_LENGTH} символов`);
  const explicitDev = filled.NODE_ENV === "development" || filled.NODE_ENV === "test";
  if (!explicitDev && e.APP_ENCRYPTION_KEY === undefined) problems.push("APP_ENCRYPTION_KEY: обязательна (без неё — только при явном NODE_ENV=development или test)");
  let encryptionKey = developmentEncryptionKey();
  if (e.APP_ENCRYPTION_KEY !== undefined) {
    try { encryptionKey = encryptionKeyFrom(e.APP_ENCRYPTION_KEY); } catch (error) { problems.push((error as Error).message); }
  }
  if ((e.ANTIDEBOT_BASE_URL === undefined) !== (e.ANTIDEBOT_API_TOKEN === undefined)) problems.push("ANTIDEBOT_BASE_URL и ANTIDEBOT_API_TOKEN: задаются вместе");
  const s3Keys = ["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;
  if (s3Keys.some((k) => e[k] !== undefined)) for (const k of s3Keys) if (e[k] === undefined) problems.push(`${k}: обязательна`);
  if (problems.length) throw new ConfigError(`Неверные настройки окружения: ${problems.join("; ")}`);

  return {
    nodeEnv: e.NODE_ENV, port: e.PORT, host: e.HOST, databaseUrl: e.DATABASE_URL,
    testLogin: e.TEST_LOGIN === "1", trustProxy: e.TRUST_PROXY === "1", imageProvider,
    ...(e.ANTIDEBOT_BASE_URL && e.ANTIDEBOT_API_TOKEN && {
      antidebot: {
        baseUrl: e.ANTIDEBOT_BASE_URL.replace(/\/+$/, ""), apiToken: e.ANTIDEBOT_API_TOKEN.trim(),
        ...(e.ANTIDEBOT_VNC_URL && { vncUrl: e.ANTIDEBOT_VNC_URL.replace(/\/+$/, "") }),
        ...(e.ANTIDEBOT_VNC_BASIC_AUTH && { vncBasicAuth: e.ANTIDEBOT_VNC_BASIC_AUTH.trim() }),
        mcpUrl: e.ELEVENLABS_MCP_URL, oauthClientId: e.ELEVENLABS_MCP_CLIENT_ID,
      },
    }),
    encryptionKey,
    files: {
      dir: e.FILES_DIR, urlSecret: e.FILES_URL_SECRET,
      ...(e.S3_ENDPOINT && e.S3_REGION && e.S3_BUCKET && e.S3_ACCESS_KEY_ID && e.S3_SECRET_ACCESS_KEY && {
        s3: { endpoint: e.S3_ENDPOINT, region: e.S3_REGION, bucket: e.S3_BUCKET, accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY },
      }),
    },
    ...(e.ADMIN_EMAIL && e.ADMIN_PASSWORD && { firstAdmin: { email: e.ADMIN_EMAIL.trim().toLowerCase(), password: e.ADMIN_PASSWORD } }),
    generationTimeoutMs: e.GENERATION_TIMEOUT_MS, videoGenerationTimeoutMs: e.VIDEO_GENERATION_TIMEOUT_MS,
    videoLateWatchMs: e.VIDEO_LATE_WATCH_MS, videoMaxBytes: e.VIDEO_MAX_BYTES, videoProcessingConcurrency: e.VIDEO_PROCESSING_CONCURRENCY,
    publicBaseUrl: e.PUBLIC_BASE_URL, outboundProxyUrl: e.HTTPS_PROXY,
    serveClient: e.SERVE_CLIENT ? e.SERVE_CLIENT === "1" : e.NODE_ENV === "production",
    maxActiveWorks: e.MAX_ACTIVE_WORKS, referenceUploadsMaxBytes: e.REFERENCE_UPLOADS_MAX_MB * 1024 * 1024,
    deletedResultsRetentionDays: e.DELETED_RESULTS_RETENTION_DAYS, videoRetentionDays: e.VIDEO_RETENTION_DAYS, shutdownDrainMs: e.SHUTDOWN_DRAIN_MS,
    ...(e.ERROR_LOG_DIR && { errorLog: { dir: e.ERROR_LOG_DIR, instance: e.APP_COLOR ?? hostname() } }),
    ...(imageProvider === "fake" && { fakeProvider: { dir: e.FAKE_PROVIDER_DIR, delayMs: e.FAKE_PROVIDER_DELAY_MS, pollMs: e.FAKE_PROVIDER_POLL_MS } }),
  };
}
