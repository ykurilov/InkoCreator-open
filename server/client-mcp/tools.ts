// 10 творческих инструментов клиентского MCP (без удаления работ и админских действий).
import { randomUUID } from "node:crypto";
import { and, eq, ilike, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { launchRequestSchema } from "@shared/api/generations";
import { qualityResolutionIssue, validateParams } from "@shared/catalog";
import { REFERENCE_LIMITS } from "@shared/limits";
import { priceOf, studioCreditsOf } from "@shared/pricing";
import { planVideo, type DroppedReason } from "@shared/video-plan";
import { videoPriceVersion } from "@shared/video-pricing";
import { createCharacterSheetForUser, findCharacterSheets } from "../character-sheets/index.ts";
import { walletOf } from "../credits/index.ts";
import { likeContains } from "../db/like.ts";
import { generations, references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { feedPage } from "../feed/items.ts";
import { listTab } from "../feed/tabs.ts";
import { signFileUrl } from "../files/storage.ts";
import { activeWorksCount, launchGeneration } from "../generation/index.ts";
import { findByClientId, repeatedLaunch, requestHashOf } from "../generation/launch.ts";
import { providerCatalog } from "../generation/provider-catalog.ts";
import { generationDetails } from "../generation/routes.ts";
import { isFinal } from "../generation/state.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { clientAccessFor, launchAccessFor } from "../key-sets/client-access.ts";
import { sizedForGeneration, uploadedReferences, uploadReference, withUploadGate } from "../references/index.ts";
import { fetchReferenceFromUrl } from "./fetch-url.ts";
import { baseOriginUrl, type OriginHeaders } from "./tokens.ts";

const SIGNED_URL_TTL_SECONDS = 3600;
const WAIT_FALLBACK_POLL_MS = 1500;
const MAX_WAIT_SECONDS = 25;
const MAX_WAIT_PER_USER = 4;
const MAX_WAIT_GLOBAL = 32;
const MAX_BASE64_BINARY_BYTES = REFERENCE_LIMITS.maxReferenceBytes;
const MAX_VIDEO_COMBINED_REFERENCES = 100;

type WaitGate = {
  global: number;
  perUser: Map<string, number>;
};

const waitGates = new WeakMap<AppDeps, WaitGate>();

function waitGateOf(deps: AppDeps): WaitGate {
  let gate = waitGates.get(deps);
  if (!gate) {
    gate = { global: 0, perUser: new Map() };
    waitGates.set(deps, gate);
  }
  return gate;
}

export type ToolContext = {
  deps: AppDeps;
  userId: string;
  accessUntil?: Date | null;
  requestUrl: string;
  requestHeaders?: OriginHeaders;
  signal?: AbortSignal;
  onLaunched: () => void;
};

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
};

export function absoluteFileUrl(
  deps: Pick<AppDeps, "config" | "clock">,
  requestUrl: string,
  key: string | null | undefined,
  headers?: OriginHeaders,
  accessUntil?: Date | null,
): string | null {
  if (!key) return null;
  const nowSec = Math.floor(deps.clock.now().getTime() / 1000);
  const defaultExp = nowSec + SIGNED_URL_TTL_SECONDS;
  const accessExp = accessUntil ? Math.floor(accessUntil.getTime() / 1000) : null;
  const exp = accessExp !== null ? Math.min(defaultExp, accessExp) : defaultExp;
  return `${baseOriginUrl(deps, requestUrl, headers)}${signFileUrl(deps.config.files.urlSecret, key, exp)}`;
}

const fileUrlFor = (ctx: ToolContext, key: string | null | undefined): string | null =>
  absoluteFileUrl(ctx.deps, ctx.requestUrl, key, ctx.requestHeaders, ctx.accessUntil);

// ---------------------------------------------------------------------------
// 1. get_balance
// ---------------------------------------------------------------------------
async function runGetBalance(ctx: ToolContext) {
  const [wallet, client, activeWorks] = await Promise.all([
    walletOf(ctx.deps, ctx.userId),
    clientAccessFor(ctx.deps, ctx.userId),
    activeWorksCount(ctx.deps, ctx.deps.db, ctx.userId),
  ]);
  const readyForGeneration =
    !client.blocked && Boolean(client.keySetId) && (client.access.fake === true || Boolean(client.access.elevenlabs));
  return {
    balance: wallet.balance,
    expiring: wallet.expiring,
    activeWorks,
    maxActiveWorks: ctx.deps.config.maxActiveWorks,
    readyForGeneration,
    markup: client.markup,
    ...(client.blocked ? { blockedReason: client.blocked } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. list_models
// ---------------------------------------------------------------------------
const listModelsSchema = z.object({
  kind: z.enum(["image", "video", "all"]).default("all"),
  search: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(100).default(100),
});

async function runListModels(ctx: ToolContext, rawArgs: unknown) {
  const args = listModelsSchema.parse(rawArgs ?? {});
  const client = await clientAccessFor(ctx.deps, ctx.userId);
  const catalog = providerCatalog(client.access);
  const needle = args.search?.toLowerCase() || "";
  const matches = (id: string, name: string, note: string) =>
    !needle || id.toLowerCase().includes(needle) || name.toLowerCase().includes(needle) || note.toLowerCase().includes(needle);

  const items: Record<string, unknown>[] = [];

  if (args.kind === "all" || args.kind === "image") {
    for (const m of catalog.models) {
      if (!matches(m.id, m.name, m.note)) continue;
      const defaultAspect = m.aspects.includes("1:1") ? "1:1" : m.aspects[0]!;
      const samplePrices: Record<string, number> = {};
      if (m.qualities.length > 0) {
        for (const q of m.qualities) {
          for (const res of m.resolutions) {
            if (qualityResolutionIssue(m, q.id, res)) continue;
            try {
              samplePrices[`${q.id}:${res}`] = priceOf(
                { model: m.id, quality: q.id, resolution: res, aspect: defaultAspect, referenceCount: 0 },
                client.markup,
                catalog.priceTable,
              );
            } catch {
              // skip unsupported combination
            }
          }
        }
      } else {
        for (const res of m.resolutions) {
          try {
            samplePrices[res] = priceOf(
              { model: m.id, resolution: res, aspect: defaultAspect, referenceCount: 0 },
              client.markup,
              catalog.priceTable,
            );
          } catch {
            // skip unsupported combination
          }
        }
      }
      items.push({
        kind: "image",
        id: m.id,
        name: m.name,
        note: m.note,
        qualities: m.qualities.map((q) => q.id),
        resolutions: m.resolutions,
        aspects: m.aspects,
        maxReferences: m.maxReferences,
        transparency: Boolean(m.transparency),
        samplePrices,
      });
    }
  }

  if (args.kind === "all" || args.kind === "video") {
    for (const v of catalog.video) {
      if (!matches(v.id, v.name, v.note)) continue;
      const aspects = [...new Set(v.resolutions.flatMap((r) => r.sizes.map((s) => s.aspect)))];
      items.push({
        kind: "video",
        id: v.id,
        name: v.name,
        note: v.note,
        resolutions: v.resolutions.map((r) => r.id),
        aspects,
        duration: v.duration,
        sound: v.sound.kind,
        promptRequired: v.promptRequired,
        modes: v.modes.map((m) => m.id),
        frames: v.limits.frames,
        maxReferences: v.limits.references,
        maxVideoReferences: v.limits.videos?.max ?? 0,
        maxAudioReferences: v.limits.audios?.max ?? 0,
        rates: v.rates.map((r) => ({
          resolution: r.resolution,
          sound: r.sound,
          creditsPerSecond: studioCreditsOf(r.creditsPerSecond, client.markup),
        })),
      });
    }
  }

  return {
    models: items.slice(0, args.limit),
    total: items.length,
    markup: client.markup,
  };
}

// ---------------------------------------------------------------------------
// 3. upload_reference
// ---------------------------------------------------------------------------
const uploadReferenceSchema = z.object({
  base64: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  filename: z.string().trim().min(1).max(200).optional(),
  mimeType: z.string().trim().min(1).max(100).optional(),
});

const EXT_FOR_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
};

type PreparedBase64 = {
  compact: string;
  mime: string;
  filename: string;
  estimatedBytes: number;
};

function prepareBase64(rawBase64: string, explicitFilename?: string, explicitMime?: string): PreparedBase64 {
  let mime = explicitMime?.split(";")[0]?.trim().toLowerCase() ?? "";
  let payload = rawBase64.trim();
  const dataUriMatch = /^data:([^;,]+);base64,(.*)$/is.exec(payload);
  if (dataUriMatch) {
    if (!mime) mime = dataUriMatch[1]!.trim().toLowerCase();
    payload = dataUriMatch[2]!.trim();
  }
  const compact = payload.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw invalid([{ path: "base64", message: "Некорректные данные base64" }]);
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_BASE64_BINARY_BYTES + 1024) {
    throw new HttpError(413, "too_large", `Файл в base64 больше ${MAX_BASE64_BINARY_BYTES / 1024 / 1024} МБ`);
  }
  const ext = EXT_FOR_MIME[mime] ?? "bin";
  const filename = explicitFilename ?? `upload.${ext}`;
  return { compact, mime, filename, estimatedBytes };
}

function decodePreparedBase64(prepared: PreparedBase64): File {
  const buf = Buffer.from(prepared.compact, "base64");
  if (buf.byteLength === 0) throw invalid([{ path: "base64", message: "Пустой файл" }]);
  return new File([new Uint8Array(buf)], prepared.filename, { type: prepared.mime });
}

async function runUploadReference(ctx: ToolContext, rawArgs: unknown) {
  const args = uploadReferenceSchema.parse(rawArgs ?? {});
  const hasBase64 = args.base64 !== undefined;
  const hasUrl = args.url !== undefined;
  if (hasBase64 === hasUrl) {
    throw invalid([{ path: "", message: "Укажите ровно одно поле: base64 или url" }]);
  }
  const preparedBase64 = hasBase64 ? prepareBase64(args.base64!, args.filename, args.mimeType) : null;
  const estimatedBytes = preparedBase64 ? preparedBase64.estimatedBytes : null;

  const outcome = await withUploadGate(ctx.deps, ctx.userId, estimatedBytes, async () => {
    const file = preparedBase64
      ? decodePreparedBase64(preparedBase64)
      : await fetchReferenceFromUrl(args.url!, { filename: args.filename, mimeType: args.mimeType });
    return uploadReference(ctx.deps, ctx.userId, file);
  });

  const [row] = await ctx.deps.db
    .select({ fileKey: references.fileKey, thumbKey: references.thumbKey, mime: references.mime })
    .from(references)
    .where(and(eq(references.id, outcome.reference.id), eq(references.userId, ctx.userId)));

  return {
    referenceId: outcome.reference.id,
    kind: outcome.reference.kind,
    width: outcome.reference.width,
    height: outcome.reference.height,
    durationSeconds: outcome.reference.durationMs != null ? Number((outcome.reference.durationMs / 1000).toFixed(2)) : null,
    mime: row?.mime ?? null,
    bytes: outcome.reference.bytes,
    created: outcome.created,
    url: fileUrlFor(ctx, row?.fileKey),
    previewUrl: fileUrlFor(ctx, row?.thumbKey),
  };
}

// ---------------------------------------------------------------------------
// 4. list_references
// ---------------------------------------------------------------------------
const listReferencesSchema = z.object({
  kind: z.enum(["image", "video", "audio"]).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.uuid().optional(),
});

async function runListReferences(ctx: ToolContext, rawArgs: unknown) {
  const args = listReferencesSchema.parse(rawArgs ?? {});
  const page = await uploadedReferences(ctx.deps, ctx.userId, {
    cursor: args.cursor,
    limit: args.limit,
    ...(args.kind ? { kind: args.kind } : {}),
  });
  const collected = page.items;
  const nextCursor = page.nextCursor;

  const ids = collected.map((i) => i.id);
  const keyRows = ids.length
    ? await ctx.deps.db
        .select({
          id: references.id,
          source: references.source,
          fileKey: references.fileKey,
          thumbKey: references.thumbKey,
          mime: references.mime,
          resultOriginalKey: results.originalKey,
          resultLastFrameKey: results.lastFrameKey,
          resultThumbKey: results.thumbKey,
        })
        .from(references)
        .leftJoin(results, eq(results.id, references.resultId))
        .where(and(eq(references.userId, ctx.userId), inArray(references.id, ids)))
    : [];
  const keyMap = new Map(keyRows.map((r) => [r.id, r]));

  return {
    items: collected.map((item) => {
      const k = keyMap.get(item.id);
      const mainKey = k ? (k.fileKey ?? (k.source === "video_frame" ? k.resultLastFrameKey : k.resultOriginalKey)) : null;
      const previewKey = k ? (k.thumbKey ?? k.resultThumbKey) : null;
      return {
        referenceId: item.id,
        kind: item.kind,
        width: item.width,
        height: item.height,
        durationSeconds: item.durationMs != null ? Number((item.durationMs / 1000).toFixed(2)) : null,
        bytes: item.bytes,
        mime: k?.mime ?? null,
        source: item.source,
        characterSheet: item.characterSheet,
        createdAt: item.createdAt,
        url: fileUrlFor(ctx, mainKey),
        previewUrl: fileUrlFor(ctx, previewKey),
      };
    }),
    nextCursor,
  };
}

// ---------------------------------------------------------------------------
// 5. generate_image
// ---------------------------------------------------------------------------
const generateImageSchema = z.object({
  prompt: z.string().trim().min(1, "Укажите промпт"),
  modelId: z.string().min(1, "Укажите modelId"),
  quality: z.string().min(1).optional(),
  resolution: z.string().min(1).optional(),
  aspect: z.string().min(1).optional(),
  count: z.number().int().min(1).max(4).default(1),
  transparent: z.boolean().optional(),
  referenceIds: z.array(z.uuid()).max(100).default([]),
  clientId: z.uuid().optional(),
  maxPrice: z.number().int().nonnegative().optional(),
});

const IDEMPOTENCY_CONFLICT_MSG =
  "Этот ключ повтора уже занят запуском с другими параметрами. Для нового запуска нужен новый ключ";

const VIDEO_DROPPED_REASON_TEXT: Record<DroppedReason, string> = {
  no_frames: "модель не поддерживает первый и последний кадры",
  no_last_frame: "модель не поддерживает последний кадр",
  last_without_first: "последний кадр нельзя передать без первого",
  no_references: "модель не поддерживает референс-изображения",
  frames_without_references: "модель не позволяет совмещать кадры (firstFrameId/lastFrameId) с референсами",
  over_limit: "превышен лимит числа референсов для этой модели",
  no_video_references: "модель не поддерживает видео-референсы",
  no_audio_references: "модель не поддерживает аудио-референсы",
  videos_too_long: "превышена суммарная длительность видео-референсов для этой модели",
  videos_too_heavy: "превышен суммарный размер файлов для этой модели",
  audios_too_long: "превышена суммарная длительность аудио-референсов для этой модели",
  video_needs_image: "для видео-референса этой модели также нужен референс-изображение",
  image_needs_video: "для референс-изображения этой модели также нужен видео-референс",
};

function formatLaunchToolOutput(outcome: Awaited<ReturnType<typeof launchGeneration>>) {
  return {
    generationId: outcome.response.generation.id,
    status: outcome.response.generation.status,
    count: outcome.response.results.length,
    priceTotal: outcome.response.generation.priceTotal,
    balance: outcome.response.balance,
    resultIds: outcome.response.results.map((r) => r.id),
    created: outcome.created,
  };
}

async function runGenerateImage(ctx: ToolContext, rawArgs: unknown) {
  const args = generateImageSchema.parse(rawArgs ?? {});
  if (args.clientId) {
    const existing = await findByClientId(ctx.deps.db, ctx.userId, args.clientId);
    if (existing) {
      if (existing.kind !== "image" || existing.params.kind === "video") {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const existingParams = existing.params;
      const background =
        args.transparent !== undefined
          ? (args.transparent ? ("transparent" as const) : undefined)
          : existingParams.background === "transparent"
            ? ("transparent" as const)
            : undefined;
      if (
        existing.modelId !== args.modelId ||
        existing.count !== args.count ||
        (args.quality !== undefined && existingParams.quality !== args.quality) ||
        (args.resolution !== undefined && existingParams.resolution !== args.resolution) ||
        (args.aspect !== undefined &&
          existingParams.aspect !== args.aspect &&
          !(args.modelId === "gpt-image-2.6-flare" && args.aspect === "auto" && existingParams.aspect === "1:1")) ||
        (args.transparent !== undefined && (existingParams.background === "transparent") !== args.transparent) ||
        (!existing.requestHash && existing.prompt !== args.prompt)
      ) {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const candidate = {
        kind: "image" as const,
        prompt: args.prompt,
        modelId: args.modelId,
        ...(args.quality !== undefined
          ? { quality: args.quality }
          : existingParams.quality !== undefined
            ? { quality: existingParams.quality }
            : {}),
        ...(background ? { background } : {}),
        resolution: args.resolution ?? existingParams.resolution,
        aspect: args.aspect ?? existingParams.aspect,
        count: args.count,
        referenceIds: args.referenceIds,
        clientId: args.clientId,
        expectedPrice: existing.priceTotal,
      };
      const parsedCandidate = launchRequestSchema.safeParse(candidate);
      if (!parsedCandidate.success) {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const { clientId: _c, expectedPrice: _p, ...asked } = parsedCandidate.data;
      const repeated = await repeatedLaunch(ctx.deps, ctx.userId, args.clientId, asked);
      if (repeated) {
        if (repeated.created || repeated.response.generation.status === "queued") ctx.onLaunched();
        return formatLaunchToolOutput(repeated);
      }
    }
  }
  const client = await launchAccessFor(ctx.deps, ctx.userId);
  const catalog = providerCatalog(client.access);
  const model = catalog.models.find((m) => m.id === args.modelId);
  if (!model) {
    throw invalid([{ path: "modelId", message: `Модель «${args.modelId}» не найдена. Вызовите list_models для списка доступных моделей` }]);
  }

  const quality =
    args.quality ??
    (model.qualities.length > 0
      ? (model.qualities.find((q) => q.id === "medium")?.id ?? model.qualities[0]!.id)
      : undefined);
  const resolution = args.resolution ?? (model.resolutions.includes("1K") ? "1K" : model.resolutions[0]!);
  const aspect = args.aspect ?? (model.aspects.includes("1:1") ? "1:1" : model.aspects[0]!);
  const uniqueRefCount = new Set(args.referenceIds).size;
  const background = args.transparent ? ("transparent" as const) : undefined;

  const issues = validateParams(
    { modelId: args.modelId, quality, background, resolution, aspect, count: args.count, referenceCount: uniqueRefCount },
    catalog.models,
  );
  if (issues.length) {
    throw invalid(issues.map((i) => (i.path === "referenceCount" ? { ...i, path: "referenceIds" } : i)));
  }

  let pricePerImage: number;
  try {
    pricePerImage = priceOf({ model: args.modelId, quality, resolution, aspect, referenceCount: uniqueRefCount }, client.markup, catalog.priceTable);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
  }
  const expectedPrice = pricePerImage * args.count;
  const hasExisting = args.clientId ? Boolean(await findByClientId(ctx.deps.db, ctx.userId, args.clientId)) : false;
  if (!hasExisting && args.maxPrice !== undefined && expectedPrice > args.maxPrice) {
    throw new HttpError(
      409,
      "price_changed",
      `Стоимость запуска (${expectedPrice} кр.) превышает указанный предел maxPrice (${args.maxPrice} кр.)`,
      { price: expectedPrice, maxPrice: args.maxPrice },
    );
  }

  const outcome = await launchGeneration(ctx.deps, ctx.userId, {
    kind: "image",
    prompt: args.prompt,
    modelId: args.modelId,
    ...(quality !== undefined ? { quality } : {}),
    ...(background ? { background } : {}),
    resolution,
    aspect,
    count: args.count,
    referenceIds: args.referenceIds,
    clientId: args.clientId ?? randomUUID(),
    expectedPrice,
  });
  if (outcome.created || outcome.response.generation.status === "queued") ctx.onLaunched();

  return formatLaunchToolOutput(outcome);
}

// ---------------------------------------------------------------------------
// 6. generate_video
// ---------------------------------------------------------------------------
const generateVideoSchema = z.object({
  prompt: z.string().trim().default(""),
  modelId: z.string().min(1, "Укажите modelId"),
  resolution: z.string().min(1).optional(),
  duration: z.number().int().positive().optional(),
  aspect: z.string().min(1).optional(),
  sound: z.boolean().optional(),
  count: z.number().int().min(1).max(4).default(1),
  firstFrameId: z.uuid().optional(),
  lastFrameId: z.uuid().optional(),
  referenceIds: z.array(z.uuid()).max(100).default([]),
  videoIds: z.array(z.uuid()).max(100).default([]),
  audioIds: z.array(z.uuid()).max(100).default([]),
  clientId: z.uuid().optional(),
  maxPrice: z.number().int().nonnegative().optional(),
});

async function runGenerateVideo(ctx: ToolContext, rawArgs: unknown) {
  const args = generateVideoSchema.parse(rawArgs ?? {});
  const combinedRefIds = [...args.referenceIds, ...args.videoIds, ...args.audioIds];
  if (args.clientId) {
    const existing = await findByClientId(ctx.deps.db, ctx.userId, args.clientId);
    if (existing) {
      if (existing.kind !== "video" || existing.params.kind !== "video") {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const existingParams = existing.params;
      const skipAspectCheck = Boolean(existing.requestHash && args.firstFrameId);
      const skipDurationCheck = Boolean(existing.requestHash && args.videoIds.length > 0);
      if (
        existing.modelId !== args.modelId ||
        existing.count !== args.count ||
        (args.resolution !== undefined && existingParams.resolution !== args.resolution) ||
        (args.duration !== undefined && !skipDurationCheck && existingParams.duration !== args.duration) ||
        (args.aspect !== undefined && !skipAspectCheck && existingParams.aspect !== args.aspect) ||
        (!existing.requestHash && existing.prompt !== args.prompt)
      ) {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const candidate = {
        kind: "video" as const,
        prompt: args.prompt,
        modelId: args.modelId,
        resolution: args.resolution ?? existingParams.resolution,
        duration: args.duration ?? existingParams.duration,
        aspect: args.aspect ?? existingParams.aspect,
        ...(args.sound !== undefined ? { sound: args.sound } : {}),
        count: args.count,
        ...(args.firstFrameId ? { firstFrameId: args.firstFrameId } : {}),
        ...(args.lastFrameId ? { lastFrameId: args.lastFrameId } : {}),
        referenceIds: combinedRefIds,
        clientId: args.clientId,
        expectedPrice: existing.priceTotal,
      };
      const parsedCandidate = launchRequestSchema.safeParse(candidate);
      if (!parsedCandidate.success) {
        throw new HttpError(409, "idempotency_conflict", IDEMPOTENCY_CONFLICT_MSG);
      }
      const { clientId: _c, expectedPrice: _p, ...askedBase } = parsedCandidate.data;
      let asked = askedBase;
      if (args.sound === undefined && existing.requestHash && requestHashOf(askedBase) !== existing.requestHash) {
        const inferredSound = existingParams.sound === "off" ? false : true;
        const withSound = { ...askedBase, sound: inferredSound };
        if (requestHashOf(withSound) === existing.requestHash) {
          asked = withSound;
        }
      }
      const repeated = await repeatedLaunch(ctx.deps, ctx.userId, args.clientId, asked);
      if (repeated) {
        if (repeated.created || repeated.response.generation.status === "queued") ctx.onLaunched();
        return formatLaunchToolOutput(repeated);
      }
    }
  }
  const client = await launchAccessFor(ctx.deps, ctx.userId);
  const catalog = providerCatalog(client.access);
  const model = catalog.video.find((m) => m.id === args.modelId);
  if (!model) {
    throw invalid([{ path: "modelId", message: `Видеомодель «${args.modelId}» не найдена. Вызовите list_models(kind: "video")` }]);
  }

  if (combinedRefIds.length > MAX_VIDEO_COMBINED_REFERENCES) {
    throw invalid([
      {
        path: "referenceIds",
        message: `Суммарно можно передать не больше ${MAX_VIDEO_COMBINED_REFERENCES} референсов (referenceIds + videoIds + audioIds)`,
      },
    ]);
  }
  const [firsts, lasts, askedRefs] = await Promise.all([
    sizedForGeneration(ctx.deps, ctx.userId, args.firstFrameId ? [args.firstFrameId] : [], "firstFrameId", { videos: false }),
    sizedForGeneration(ctx.deps, ctx.userId, args.lastFrameId ? [args.lastFrameId] : [], "lastFrameId", { videos: false }),
    sizedForGeneration(ctx.deps, ctx.userId, combinedRefIds, "referenceIds", { videos: true }),
  ]);
  const dedupRefs = askedRefs.filter((r, i) => askedRefs.findIndex((o) => o.id === r.id) === i);

  let plan: ReturnType<typeof planVideo>;
  try {
    plan = planVideo(
      model,
      {
        frames: { first: firsts[0], last: lasts[0] },
        references: dedupRefs,
        duration: args.duration,
        resolution: args.resolution,
        aspect: args.aspect,
        sound: args.sound,
        count: args.count,
      },
      { markup: client.markup, version: videoPriceVersion(client.markup, catalog.video) },
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalid([{ path: "modelId", message: error instanceof Error ? error.message : "Эта комбинация параметров не поддерживается моделью" }]);
  }

  if (plan.dropped.length > 0) {
    const issues = plan.dropped.map((item) => {
      const path =
        item.what === "first"
          ? "firstFrameId"
          : item.what === "last"
            ? "lastFrameId"
            : args.videoIds.includes(item.id)
              ? "videoIds"
              : args.audioIds.includes(item.id)
                ? "audioIds"
                : "referenceIds";
      return { path, message: `${path} (${item.id}): ${VIDEO_DROPPED_REASON_TEXT[item.reason]}` };
    });
    throw new HttpError(
      422,
      "invalid",
      `Модель «${model.id}» не поддерживает часть переданных файлов — генерация не запущена: ${issues.map((i) => i.message).join("; ")}`,
      { issues, dropped: plan.dropped },
    );
  }

  const hasExisting = args.clientId ? Boolean(await findByClientId(ctx.deps.db, ctx.userId, args.clientId)) : false;
  if (!hasExisting && args.maxPrice !== undefined && plan.price.total > args.maxPrice) {
    throw new HttpError(
      409,
      "price_changed",
      `Стоимость запуска (${plan.price.total} кр.) превышает указанный предел maxPrice (${args.maxPrice} кр.)`,
      { price: plan.price.total, maxPrice: args.maxPrice },
    );
  }

  const outcome = await launchGeneration(ctx.deps, ctx.userId, {
    kind: "video",
    prompt: args.prompt,
    modelId: args.modelId,
    resolution: args.resolution ?? plan.chosen.resolution,
    duration: args.duration ?? plan.chosen.duration,
    aspect: args.aspect ?? plan.chosen.aspect,
    ...(args.sound !== undefined ? { sound: args.sound } : {}),
    count: args.count,
    ...(args.firstFrameId ? { firstFrameId: args.firstFrameId } : {}),
    ...(args.lastFrameId ? { lastFrameId: args.lastFrameId } : {}),
    referenceIds: combinedRefIds,
    clientId: args.clientId ?? randomUUID(),
    expectedPrice: plan.price.total,
  });
  if (outcome.created || outcome.response.generation.status === "queued") ctx.onLaunched();

  return formatLaunchToolOutput(outcome);
}

// ---------------------------------------------------------------------------
// 7. get_generation
// ---------------------------------------------------------------------------
const getGenerationSchema = z.object({
  generationId: z.uuid("Укажите корректный UUID generationId"),
  waitSeconds: z.number().min(0).max(MAX_WAIT_SECONDS).default(0),
});

async function waitForFinalStatus(ctx: ToolContext, generationId: string, waitMs: number): Promise<void> {
  if (waitMs <= 0 || ctx.signal?.aborted) return;

  const gate = waitGateOf(ctx.deps);
  const currentUserWaits = gate.perUser.get(ctx.userId) ?? 0;
  if (gate.global >= MAX_WAIT_GLOBAL || currentUserWaits >= MAX_WAIT_PER_USER) {
    return;
  }

  gate.global += 1;
  gate.perUser.set(ctx.userId, currentUserWaits + 1);

  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let checking = false;
      let recheckNeeded = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        unsubscribe();
        ctx.signal?.removeEventListener("abort", finish);
        resolve();
      };

      const schedulePoll = () => {
        if (settled) return;
        if (pollTimer !== null) clearTimeout(pollTimer);
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void checkDb();
        }, WAIT_FALLBACK_POLL_MS);
      };

      const checkDb = async () => {
        if (settled) return;
        if (checking) {
          recheckNeeded = true;
          return;
        }
        checking = true;
        try {
          do {
            recheckNeeded = false;
            const [row] = await ctx.deps.db
              .select({ status: generations.status })
              .from(generations)
              .where(and(eq(generations.id, generationId), eq(generations.userId, ctx.userId)));
            if (!row || isFinal(row.status)) {
              finish();
              return;
            }
          } while (recheckNeeded && !settled);
        } catch {
          // ignore transient errors; fallback timer or deadline will handle it
        } finally {
          checking = false;
        }
        schedulePoll();
      };

      const unsubscribe = ctx.deps.bus.subscribe(ctx.userId, (event) => {
        if (event.type === "generation" && event.data.id === generationId && isFinal(event.data.status)) {
          finish();
        } else if (event.type === "result" && event.data.generationId === generationId) {
          void checkDb();
        }
      });

      const deadlineTimer = setTimeout(finish, waitMs);
      ctx.signal?.addEventListener("abort", finish, { once: true });

      // Re-check immediately after subscribing to close any race window.
      void checkDb();
    });
  } finally {
    gate.global -= 1;
    const left = (gate.perUser.get(ctx.userId) ?? 1) - 1;
    if (left <= 0) {
      gate.perUser.delete(ctx.userId);
    } else {
      gate.perUser.set(ctx.userId, left);
    }
  }
}

type ResultKeyRow = {
  id: string;
  originalKey: string | null;
  previewKey: string | null;
  fileExpiredAt: Date | null;
};

function formatGenerationPayload(
  ctx: ToolContext,
  details: Awaited<ReturnType<typeof generationDetails>>,
  keyMap: Map<string, ResultKeyRow>,
) {
  return {
    id: details.id,
    generationId: details.id,
    kind: details.kind,
    status: details.status,
    prompt: details.prompt,
    modelId: details.modelId,
    params: details.params,
    count: details.count,
    priceTotal: details.priceTotal,
    refunded: details.refunded,
    createdAt: details.createdAt,
    error: details.error,
    results: details.results.map((r) => {
      const k = keyMap.get(r.id);
      const ready = r.status === "ready";
      return {
        id: r.id,
        resultId: r.id,
        kind: r.kind,
        status: r.status,
        width: r.width,
        height: r.height,
        favorite: r.isFavorite,
        failure: r.failure,
        createdAt: r.createdAt,
        downloadUrl: ready && k && !k.fileExpiredAt ? fileUrlFor(ctx, k.originalKey) : null,
        previewUrl: ready && k ? fileUrlFor(ctx, k.previewKey) : null,
      };
    }),
  };
}

async function runGetGeneration(ctx: ToolContext, rawArgs: unknown) {
  const args = getGenerationSchema.parse(rawArgs ?? {});
  let details = await generationDetails(ctx.deps, ctx.userId, args.generationId);
  if (args.waitSeconds > 0 && !isFinal(details.status)) {
    await waitForFinalStatus(ctx, args.generationId, Math.round(args.waitSeconds * 1000));
    if (ctx.signal?.aborted) {
      return formatGenerationPayload(ctx, details, new Map());
    }
    details = await generationDetails(ctx.deps, ctx.userId, args.generationId);
  }

  const keyRows = await ctx.deps.db
    .select({
      id: results.id,
      originalKey: results.originalKey,
      previewKey: results.previewKey,
      fileExpiredAt: results.fileExpiredAt,
    })
    .from(results)
    .where(and(eq(results.generationId, details.id), eq(results.userId, ctx.userId)));
  const keyMap = new Map(keyRows.map((r) => [r.id, r]));

  return formatGenerationPayload(ctx, details, keyMap);
}

// ---------------------------------------------------------------------------
// 8. list_works
// ---------------------------------------------------------------------------
const listWorksSchema = z.object({
  tab: z.enum(["all", "images", "videos", "favorites"]).default("all"),
  search: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(200).optional(),
});

async function runListWorks(ctx: ToolContext, rawArgs: unknown) {
  const args = listWorksSchema.parse(rawArgs ?? {});
  const searchWhere = args.search
    ? or(ilike(generations.prompt, likeContains(args.search)), ilike(generations.modelId, likeContains(args.search)))
    : undefined;

  let page;
  if (args.tab === "all") {
    const cursor = args.cursor === undefined ? undefined : z.uuid().parse(args.cursor);
    page = await feedPage(ctx.deps, ctx.userId, { cursor, limit: args.limit, where: searchWhere });
  } else {
    page = await listTab(ctx.deps, ctx.userId, { tab: args.tab, cursor: args.cursor, limit: args.limit, where: searchWhere });
  }

  const ids = page.items.map((i) => i.id);
  const keyRows = ids.length
    ? await ctx.deps.db
        .select({
          id: results.id,
          originalKey: results.originalKey,
          previewKey: results.previewKey,
          fileExpiredAt: results.fileExpiredAt,
        })
        .from(results)
        .where(and(eq(results.userId, ctx.userId), inArray(results.id, ids)))
    : [];
  const keyMap = new Map(keyRows.map((r) => [r.id, r]));

  return {
    items: page.items.map((item) => {
      const k = keyMap.get(item.id);
      const ready = item.status === "ready";
      return {
        resultId: item.id,
        generationId: item.generationId,
        kind: item.kind,
        status: item.status,
        prompt: item.prompt,
        modelId: item.modelId,
        width: item.width,
        height: item.height,
        favorite: item.isFavorite,
        createdAt: item.createdAt,
        downloadUrl: ready && k && !k.fileExpiredAt ? fileUrlFor(ctx, k.originalKey) : null,
        previewUrl: ready && k ? fileUrlFor(ctx, k.previewKey) : null,
      };
    }),
    nextCursor: page.nextCursor,
  };
}

// ---------------------------------------------------------------------------
// 9. list_character_sheets
// ---------------------------------------------------------------------------
const listCharacterSheetsSchema = z.object({
  name: z.string().trim().max(60).optional(),
});

async function runListCharacterSheets(ctx: ToolContext, rawArgs: unknown) {
  const args = listCharacterSheetsSchema.parse(rawArgs ?? {});
  const sheets = await findCharacterSheets(ctx.deps, ctx.userId, args.name || undefined);
  const refIds = sheets.map((s) => s.referenceId);
  const keyRows = refIds.length
    ? await ctx.deps.db
        .select({
          id: references.id,
          fileKey: references.fileKey,
          thumbKey: references.thumbKey,
          originalKey: results.originalKey,
          previewKey: results.previewKey,
          resultThumbKey: results.thumbKey,
        })
        .from(references)
        .leftJoin(results, eq(results.id, references.resultId))
        .where(and(eq(references.userId, ctx.userId), inArray(references.id, refIds)))
    : [];
  const keyMap = new Map(keyRows.map((r) => [r.id, r]));

  return {
    sheets: sheets.map((s) => {
      const k = keyMap.get(s.referenceId);
      const mainKey = k ? (k.fileKey ?? k.originalKey) : null;
      const previewKey = k ? (k.previewKey ?? k.thumbKey ?? k.resultThumbKey) : null;
      return {
        referenceId: s.referenceId,
        resultId: s.resultId,
        name: s.name,
        width: s.width,
        height: s.height,
        photos: s.photos,
        createdAt: s.createdAt,
        url: fileUrlFor(ctx, mainKey),
        previewUrl: fileUrlFor(ctx, previewKey),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 10. build_character_sheet
// ---------------------------------------------------------------------------
const buildCharacterSheetSchema = z.object({
  name: z.string().trim().min(1, "Укажите имя карты").max(60, "Имя до 60 символов"),
  faceReferenceIds: z.array(z.uuid()).min(1, "Нужно от 1 до 4 фото лица").max(4, "Максимум 4 фото лица"),
  bodyReferenceId: z.uuid("Укажите UUID фото в рост"),
  clientId: z.uuid().optional(),
});

async function runBuildCharacterSheet(ctx: ToolContext, rawArgs: unknown) {
  const args = buildCharacterSheetSchema.parse(rawArgs ?? {});
  const outcome = await createCharacterSheetForUser(ctx.deps, ctx.userId, {
    name: args.name,
    faceReferenceIds: args.faceReferenceIds,
    bodyReferenceId: args.bodyReferenceId,
    ...(args.clientId ? { clientId: args.clientId } : {}),
  });

  const [k] = await ctx.deps.db
    .select({ fileKey: references.fileKey, originalKey: results.originalKey })
    .from(references)
    .leftJoin(results, eq(results.id, references.resultId))
    .where(and(eq(references.id, outcome.response.reference.id), eq(references.userId, ctx.userId)));

  return {
    referenceId: outcome.response.reference.id,
    resultId: outcome.response.resultId,
    name: args.name,
    bodyFaceFound: outcome.response.bodyFaceFound,
    created: outcome.created,
    url: fileUrlFor(ctx, k ? (k.fileKey ?? k.originalKey) : null),
  };
}

// ---------------------------------------------------------------------------
// Реестр инструментов и JSON Schema
// ---------------------------------------------------------------------------
type ToolEntry = {
  definition: McpToolDefinition;
  handler: (ctx: ToolContext, args: unknown) => Promise<Record<string, unknown>>;
};

const TOOLS: ToolEntry[] = [
  {
    definition: {
      name: "get_balance",
      description: "Проверить баланс кредитов, сгорающие партии, число активных работ и готовность аккаунта к генерации.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runGetBalance,
  },
  {
    definition: {
      name: "list_models",
      description: "Получить список доступных моделей картинок и видео с параметрами и ценами в кредитах студии для вашего аккаунта.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["image", "video", "all"], default: "all" },
          search: { type: "string", description: "Поиск по id, названию или описанию модели" },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 100 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runListModels,
  },
  {
    definition: {
      name: "upload_reference",
      description: "Загрузить референс (картинку, видео или аудио) из base64 или по публичной HTTPS-ссылке.",
      inputSchema: {
        type: "object",
        properties: {
          base64: { type: "string", description: "Содержимое файла в base64 (или data URI). Укажите либо base64, либо url." },
          url: { type: "string", description: "Публичная HTTPS-ссылка на файл. Укажите либо url, либо base64." },
          filename: { type: "string", description: "Имя файла (например, photo.png)" },
          mimeType: { type: "string", description: "MIME-тип файла (например, image/png)" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handler: runUploadReference,
  },
  {
    definition: {
      name: "list_references",
      description: "Показать загруженные референсы пользователя (картинки, видео, аудио, карты персонажей) с временными ссылками.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["image", "video", "audio"] },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
          cursor: { type: "string", format: "uuid" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runListReferences,
  },
  {
    definition: {
      name: "generate_image",
      description:
        "Запустить генерацию изображения выбранной моделью со списанием кредитов. Поддерживает референсы, прозрачный фон, maxPrice и clientId. Для безопасных повторов без повторного списания обязательно передавайте один и тот же UUID в clientId.",
      inputSchema: {
        type: "object",
        required: ["prompt", "modelId"],
        properties: {
          prompt: { type: "string", minLength: 1 },
          modelId: { type: "string", minLength: 1 },
          quality: { type: "string" },
          resolution: { type: "string" },
          aspect: { type: "string" },
          count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
          transparent: { type: "boolean" },
          referenceIds: { type: "array", items: { type: "string", format: "uuid" } },
          clientId: {
            type: "string",
            format: "uuid",
            description: "Для безопасных повторов без повторного списания обязательно передавайте один и тот же UUID в clientId",
          },
          maxPrice: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handler: runGenerateImage,
  },
  {
    definition: {
      name: "generate_video",
      description:
        "Запустить генерацию видео выбранной моделью со списанием кредитов. Поддерживает первый/последний кадр, референсы, звук, maxPrice и clientId. Для безопасных повторов без повторного списания обязательно передавайте один и тот же UUID в clientId.",
      inputSchema: {
        type: "object",
        required: ["modelId"],
        properties: {
          prompt: { type: "string" },
          modelId: { type: "string", minLength: 1 },
          resolution: { type: "string" },
          duration: { type: "integer", minimum: 1 },
          aspect: { type: "string" },
          sound: { type: "boolean" },
          count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
          firstFrameId: { type: "string", format: "uuid" },
          lastFrameId: { type: "string", format: "uuid" },
          referenceIds: { type: "array", items: { type: "string", format: "uuid" } },
          videoIds: { type: "array", items: { type: "string", format: "uuid" } },
          audioIds: { type: "array", items: { type: "string", format: "uuid" } },
          clientId: {
            type: "string",
            format: "uuid",
            description: "Для безопасных повторов без повторного списания обязательно передавайте один и тот же UUID в clientId",
          },
          maxPrice: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handler: runGenerateVideo,
  },
  {
    definition: {
      name: "get_generation",
      description: "Получить статус генерации и временные подписанные ссылки на готовые файлы. Параметр waitSeconds (0..25) позволяет подождать завершения.",
      inputSchema: {
        type: "object",
        required: ["generationId"],
        properties: {
          generationId: { type: "string", format: "uuid" },
          waitSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runGetGeneration,
  },
  {
    definition: {
      name: "list_works",
      description: "Показать список работ в ленте пользователя (картинки, видео, избранное) с поиском и подписанными ссылками на скачивание.",
      inputSchema: {
        type: "object",
        properties: {
          tab: { type: "string", enum: ["all", "images", "videos", "favorites"], default: "all" },
          search: { type: "string", description: "Поиск по промпту или id модели" },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
          cursor: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runListWorks,
  },
  {
    definition: {
      name: "list_character_sheets",
      description: "Показать готовые карты персонажей пользователя с подписанными ссылками.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Фильтр по имени персонажа" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handler: runListCharacterSheets,
  },
  {
    definition: {
      name: "build_character_sheet",
      description:
        "Собрать карту персонажа (референс-лист) из 1–4 фото лица и одного фото в рост. Бесплатно, без списания кредитов. Для безопасного повтора без создания дубликата передавайте один и тот же UUID в clientId.",
      inputSchema: {
        type: "object",
        required: ["name", "faceReferenceIds", "bodyReferenceId"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 60 },
          faceReferenceIds: { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: 4 },
          bodyReferenceId: { type: "string", format: "uuid" },
          clientId: {
            type: "string",
            format: "uuid",
            description: "Для безопасного повтора без создания дубликата передавайте один и тот же UUID в clientId",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    handler: runBuildCharacterSheet,
  },
];

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = TOOLS.map((t) => t.definition);
const TOOL_MAP = new Map<string, ToolEntry>(TOOLS.map((t) => [t.definition.name, t]));

export function findMcpTool(name: string): ToolEntry | undefined {
  return TOOL_MAP.get(name);
}
