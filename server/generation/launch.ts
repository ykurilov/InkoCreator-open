// Подготовка и транзакционный запуск генерации (картинки и видео) с идемпотентностью по clientId.
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { launchDraftSchema, launchRequestSchema, type LaunchDraftInput, type LaunchResponse } from "@shared/api/generations";
import { sizeOf, validateParams } from "@shared/catalog";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import { modelPromptIssue, promptForModel, type PromptInputs } from "@shared/model-mentions";
import { priceOf } from "@shared/pricing";
import { remapMentions, type MentionKind, type MentionRef } from "@shared/prompt-mentions";
import { planVideo, type InputIssue, type VideoPlan } from "@shared/video-plan";
import { videoPriceVersion } from "@shared/video-pricing";
import { accessEnded, accessState } from "../access/accounts.ts";
import * as credits from "../credits/index.ts";
import { InsufficientCreditsError } from "../credits/index.ts";
import { withTransaction } from "../db/client.ts";
import { newId, newProviderTaskId } from "../db/ids.ts";
import { generationReferences, generations, keySets, results, serviceSettings, users, type GenerationParams } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { feedItemsOfGeneration, toFeedItem } from "../feed/index.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { CLIENT_BLOCK_MESSAGES, launchAccessFor, type ClientAccess } from "../key-sets/client-access.ts";
import { isMcpStatusReady } from "../key-sets/registry.ts";
import * as references from "../references/index.ts";
import { DEFAULT_PRICE_MARKUP, toServiceSettings, type ServiceSettings } from "../service-settings/index.ts";
import { assertRoomForWorks, lockActiveWorks } from "./active-limit.ts";
import { providerCatalog, videoModelFor } from "./provider-catalog.ts";
import { routeForLaunch, type LaunchTarget, type ProviderAccess } from "./provider-choice.ts";

const LEGACY_USD_PER_1000_CREDITS = 0.1;

type KeySetLaunchRow = {
  elevenlabsMcpUrl: string | null;
  elevenlabsMcpToken: string | null;
  elevenlabsMcpLastStatus: string | null;
};

function accessFromKeySetRow(row: KeySetLaunchRow, settings: ServiceSettings, fake: boolean): ProviderAccess {
  if (fake) return { fake: true, elevenlabs: { prices: settings.elevenlabsPrices } };
  const mcpReady =
    isMcpStatusReady(row.elevenlabsMcpLastStatus) &&
    Boolean(row.elevenlabsMcpUrl && row.elevenlabsMcpToken);
  return mcpReady ? { elevenlabs: { prices: settings.elevenlabsPrices } } : {};
}

type GenerationRow = typeof generations.$inferSelect;
type ImageDraft = Extract<LaunchDraftInput, { kind: "image" }>;
type VideoDraft = Extract<LaunchDraftInput, { kind: "video" }>;
type ReferenceLink = { referenceId: string; role: "reference" | "first_frame" | "last_frame"; position: number };

export type LaunchPlan = {
  kind: "image" | "video"; prompt: string; params: GenerationParams;
  pricePerImage: number; priceTotal: number; priceVersion: string; timeoutMs: number;
  pending: { width: number; height: number; durationMs?: number };
  links: ReferenceLink[]; dropped: VideoPlan["dropped"]; target: LaunchTarget;
  client: ClientAccess & { keySetId: string };
  priceAtSettings?: (markup: number, access: ProviderAccess) => { priceTotal: number; priceVersion: string };
};
export type LaunchOutcome = { created: boolean; response: LaunchResponse };
export type LaunchRecord = { clientId: string; requestHash: string; modelId: string; count: number; sourceResultId?: string };

const INPUT_ISSUE_TEXT: Record<InputIssue, string> = {
  min_side: "Слишком маленький размер для этой модели", ratio: "Слишком вытянутые пропорции для этой модели",
  too_large: "Слишком большой размер для этой модели", too_short: "Слишком короткий ролик для этой модели",
  too_long: "Слишком длинный файл для этой модели", too_heavy: "Слишком тяжёлый файл для этой модели",
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const requestHashOf = (request: unknown) => createHash("sha256").update(canonicalJson(request)).digest("hex");

export function sameRequestOrThrow(existing: GenerationRow, requestHash: string): GenerationRow {
  if (existing.requestHash && existing.requestHash !== requestHash) {
    throw new HttpError(409, "idempotency_conflict", "Этот ключ повтора уже занят запуском с другими параметрами. Для нового запуска нужен новый ключ");
  }
  return existing;
}

export const findByClientId = async (db: Pick<AppDeps["db"], "select">, userId: string, clientId: string) =>
  (await db.select().from(generations).where(and(eq(generations.userId, userId), eq(generations.clientId, clientId))))[0];

export async function repeatedLaunch(deps: AppDeps, userId: string, clientId: string, request?: unknown): Promise<LaunchOutcome | null> {
  const existing = await findByClientId(deps.db, userId, clientId);
  return existing ? existingOutcome(deps, request === undefined ? existing : sameRequestOrThrow(existing, requestHashOf(request))) : null;
}

async function existingOutcome(deps: AppDeps, g: GenerationRow): Promise<LaunchOutcome> {
  return {
    created: false,
    response: {
      generation: { id: g.id, status: g.status, priceTotal: g.priceTotal, createdAt: g.createdAt.toISOString() },
      results: await feedItemsOfGeneration(deps, g.id),
      balance: (await credits.walletOf(deps, g.userId)).balance,
    },
  };
}

const MAX_CREDITS_INT = 2_000_000_000;

function assertSafeLaunchPrice(pricePerImage: number, priceTotal: number): void {
  if (
    !Number.isSafeInteger(pricePerImage) ||
    !Number.isSafeInteger(priceTotal) ||
    pricePerImage < 1 ||
    priceTotal < 1 ||
    pricePerImage > MAX_CREDITS_INT ||
    priceTotal > MAX_CREDITS_INT
  ) {
    throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
  }
}

const priceChanged = (price: number, priceVersion: string) =>
  new HttpError(409, "price_changed", "Цена изменилась. Проверьте и запустите ещё раз", { price, priceVersion });

function promptWithMentions(prompt: string, asked: readonly MentionRef[], sent: readonly string[], kinds?: readonly MentionKind[]): string {
  const res = remapMentions(prompt, asked, sent, kinds);
  if (res.ok) return res.prompt;
  const message = res.reason === "unknown"
    ? `${res.mention}: такого референса нет — ${res.of === "image" ? "картинок" : res.of === "video" ? "роликов" : "аудио"} в запуске: ${res.count}`
    : `${res.mention} не уйдёт в модель — уберите ссылку из промпта или выберите другую модель`;
  throw new HttpError(422, "invalid", message, { issues: [{ path: "prompt", message }] });
}

function modelPromptOf(modelId: string, prompt: string, inputs: PromptInputs): string {
  const modelPrompt = promptForModel(modelId, prompt, inputs);
  const message = modelPromptIssue(modelId, modelPrompt);
  if (message) throw invalid([{ path: "prompt", message }]);
  return modelPrompt;
}

async function prepareImage(deps: AppDeps, userId: string, input: ImageDraft, expectedPrice?: number): Promise<LaunchPlan> {
  const client = await launchAccessFor(deps, userId), { models, priceTable } = providerCatalog(client.access);
  // Старые вкладки и повторы генераций Flare ещё присылают «Авто». MCP принимает только явные пропорции.
  if (input.modelId === "gpt-image-2.6-flare" && input.aspect === "auto" && input.resolution === "1K") {
    input = { ...input, aspect: "1:1" };
  }
  const uniqueRefIds = [...new Set(input.referenceIds)];
  const issues = validateParams({ modelId: input.modelId, quality: input.quality, background: input.background, resolution: input.resolution, aspect: input.aspect, count: input.count, referenceCount: uniqueRefIds.length }, models);
  if (issues.length) throw invalid(issues.map((i) => (i.path === "referenceCount" ? { ...i, path: "referenceIds" } : i)));

  const prompt = promptWithMentions(input.prompt, input.referenceIds.map((id) => ({ id, kind: "image" as const })), uniqueRefIds, ["image"]);
  modelPromptOf(input.modelId, prompt, { frames: 0, images: uniqueRefIds.length, videos: 0 });
  const target: LaunchTarget = { kind: "image", modelId: input.modelId };
  const priceInput = {
    model: input.modelId,
    quality: input.quality,
    resolution: input.resolution,
    aspect: input.aspect,
    referenceCount: uniqueRefIds.length,
  };
  let pricePerImage: number;
  try {
    pricePerImage = priceOf(priceInput, client.markup, priceTable);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
  }
  const priceTotal = pricePerImage * input.count;
  assertSafeLaunchPrice(pricePerImage, priceTotal);
  if (expectedPrice !== undefined && expectedPrice !== priceTotal) throw priceChanged(priceTotal, priceTable.version);

  const refs = await references.resolveForGeneration(deps, userId, uniqueRefIds);
  const size = sizeOf(input.modelId, input.resolution, input.aspect);
  return {
    kind: "image", prompt,
    params: { ...(input.background ? { background: input.background } : {}), ...(input.quality !== undefined ? { quality: input.quality } : {}), resolution: input.resolution, aspect: input.aspect, ...size },
    pricePerImage, priceTotal, priceVersion: priceTable.version, timeoutMs: deps.config.generationTimeoutMs,
    pending: size ?? sizeOf(input.modelId, input.resolution, "1:1")!,
    links: refs.map((ref, position) => ({ referenceId: ref.id, role: "reference", position })), dropped: [],
    target,
    client,
    priceAtSettings: (markup, access) => {
      const { priceTable: freshTable } = providerCatalog(access);
      return { priceTotal: priceOf(priceInput, markup, freshTable) * input.count, priceVersion: freshTable.version };
    },
  };
}

async function prepareVideo(deps: AppDeps, userId: string, input: VideoDraft, expectedPrice?: number): Promise<LaunchPlan> {
  const client = await launchAccessFor(deps, userId), model = videoModelFor(client.access, input.modelId);
  if (!model) throw invalid([{ path: "modelId", message: "Такой модели нет" }]);
  const [firsts, lasts, askedRefs] = await Promise.all([
    references.sizedForGeneration(deps, userId, input.firstFrameId ? [input.firstFrameId] : [], "firstFrameId", { videos: false }),
    references.sizedForGeneration(deps, userId, input.lastFrameId ? [input.lastFrameId] : [], "lastFrameId", { videos: false }),
    references.sizedForGeneration(deps, userId, input.referenceIds, "referenceIds", { videos: true }),
  ]);
  const refs = askedRefs.filter((r, i) => askedRefs.findIndex((o) => o.id === r.id) === i);
  let plan: VideoPlan;
  try {
    plan = planVideo(
      model,
      { frames: { first: firsts[0], last: lasts[0] }, references: refs, duration: input.duration, resolution: input.resolution, aspect: input.aspect, sound: input.sound, count: input.count },
      { markup: client.markup, version: videoPriceVersion(client.markup, providerCatalog(client.access).video) },
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
  }

  if (!plan.options.durationFromVideo && plan.chosen.duration !== input.duration) {
    const { durations } = plan.options, allowed = Array.isArray(durations) ? `${durations.join(", ")} с` : `от ${durations.min} до ${durations.max} с`;
    const narrowed = Array.isArray(durations) && !("values" in model.duration && model.duration.values.length === durations.length);
    throw invalid([{ path: "duration", message: narrowed ? `С референсами или кадрами у этой модели длительность только ${allowed}` : `Такой длительности у модели нет: можно ${allowed}` }]);
  }
  if (!plan.options.resolutions.includes(input.resolution)) throw invalid([{ path: "resolution", message: "Такого разрешения у модели нет" }]);
  if (!plan.send.first && plan.chosen.aspect !== input.aspect) throw invalid([{ path: "aspect", message: "Таких пропорций у модели нет" }]);
  const [issue] = plan.issues;
  if (issue) {
    const kind = refs.find((r) => r.id === issue.id)?.kind;
    throw new HttpError(422, "invalid", kind === "video" ? "Видео не подходит модели" : kind === "audio" ? "Аудио не подходит модели" : "Картинка не подходит модели", {
      issues: [{ path: issue.what === "reference" ? "referenceIds" : `${issue.what}FrameId`, message: INPUT_ISSUE_TEXT[issue.rule] }],
      details: issue.what === "reference" ? { reference: issue.id, rule: issue.rule } : { frame: issue.what, rule: issue.rule },
    });
  }
  if (plan.promptRequired && !input.prompt.length) throw invalid([{ path: "prompt", message: "Напишите, что снять" }]);

  const asked = askedRefs.map((r) => ({ id: r.id, kind: r.kind ?? ("image" as const) }));
  const prompt = promptWithMentions(input.prompt, asked, plan.send.references);
  const sentKinds = plan.send.references.map((id) => asked.find((r) => r.id === id)?.kind);
  modelPromptOf(input.modelId, prompt, { frames: (plan.send.first ? 1 : 0) + (plan.send.last ? 1 : 0), images: sentKinds.filter((k) => k === "image").length, videos: sentKinds.filter((k) => k === "video").length, audios: sentKinds.filter((k) => k === "audio").length });
  assertSafeLaunchPrice(plan.price.perVariant, plan.price.total);
  if (expectedPrice !== undefined && expectedPrice !== plan.price.total) throw priceChanged(plan.price.total, plan.price.version);

  const shown = model.resolutions.find((r) => r.id === plan.chosen.resolution)!.sizes.find((s) => s.aspect === plan.chosen.aspect)!;
  const { first, last } = plan.send;
  const params = { kind: "video" as const, mode: plan.mode.id, duration: plan.chosen.duration, resolution: plan.chosen.resolution, aspect: plan.chosen.aspect, sound: plan.chosen.sound, ...(plan.size && "width" in plan.size ? { width: plan.size.width, height: plan.size.height } : {}) };
  return {
    kind: "video", prompt, params, pricePerImage: plan.price.perVariant, priceTotal: plan.price.total, priceVersion: plan.price.version,
    timeoutMs: deps.config.videoGenerationTimeoutMs, pending: { width: shown.width, height: shown.height, durationMs: plan.chosen.duration * 1000 },
    links: [...(first ? [{ referenceId: first, role: "first_frame" as const, position: 0 }] : []), ...(last ? [{ referenceId: last, role: "last_frame" as const, position: 0 }] : []), ...plan.send.references.map((referenceId, position) => ({ referenceId, role: "reference" as const, position }))],
    dropped: plan.dropped, target: { kind: "video", modelId: input.modelId }, client,
    priceAtSettings: (markup, access) => {
      const freshCatalog = providerCatalog(access);
      const freshModel = freshCatalog.video.find((m) => m.id === input.modelId) ?? model;
      const version = videoPriceVersion(markup, freshCatalog.video);
      let next: VideoPlan;
      try {
        next = planVideo(freshModel, { frames: { first: firsts[0], last: lasts[0] }, references: refs, duration: input.duration, resolution: input.resolution, aspect: input.aspect, sound: input.sound, count: input.count }, { markup, version });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
      }
      return { priceTotal: next.price.total, priceVersion: next.price.version };
    },
  };
}

const prepare = (deps: AppDeps, userId: string, input: LaunchDraftInput, expectedPrice?: number) =>
  input.kind === "video" ? prepareVideo(deps, userId, input, expectedPrice) : prepareImage(deps, userId, input, expectedPrice);

export const prepareLaunch = (deps: AppDeps, userId: string, body: unknown): Promise<LaunchPlan> => prepare(deps, userId, launchDraftSchema.parse(body));

export async function launchGeneration(deps: AppDeps, userId: string, body: unknown): Promise<LaunchOutcome> {
  const input = launchRequestSchema.parse(body);
  const { clientId: _c, expectedPrice: _p, ...asked } = input, requestHash = requestHashOf(asked);
  const existing = await findByClientId(deps.db, userId, input.clientId);
  if (existing) return existingOutcome(deps, sameRequestOrThrow(existing, requestHash));
  return commitLaunch(deps, userId, await prepare(deps, userId, input, input.expectedPrice), { clientId: input.clientId, requestHash, modelId: input.modelId, count: input.count });
}

export async function commitLaunch(deps: AppDeps, userId: string, prepared: LaunchPlan, record: LaunchRecord): Promise<LaunchOutcome> {
  const { clientId, requestHash, modelId, count } = record, { priceTotal } = prepared;
  assertSafeLaunchPrice(prepared.pricePerImage, priceTotal);
  const provider = routeForLaunch(prepared.client.access, prepared.target);
  if (!provider) throw new HttpError(503, "unavailable", "Эта модель сейчас недоступна. Выберите другую");

  try {
    const created = await withTransaction(deps.db, async (tx) => {
      await lockActiveWorks(tx, userId);
      if (await findByClientId(tx, userId, clientId)) return null;
      // Единый порядок блокировок с admin/routes.ts: сначала key_sets, затем users.
      const [keySet] = await tx
        .select({
          enabled: keySets.enabled,
          archivedAt: keySets.archivedAt,
          elevenlabsMcpUrl: keySets.elevenlabsMcpUrl,
          elevenlabsMcpToken: keySets.elevenlabsMcpToken,
          elevenlabsMcpLastStatus: keySets.elevenlabsMcpLastStatus,
        })
        .from(keySets)
        .where(eq(keySets.id, prepared.client.keySetId))
        .for("share");
      const [user] = await tx
        .select({
          keySetId: users.keySetId,
          access: users.access,
          accessUntil: users.accessUntil,
        })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      const now = deps.clock.now();
      if (!user) throw accessEnded("blocked");
      const state = accessState(user, now);
      if (state !== "open") throw accessEnded(state);
      if (!user.keySetId) throw new HttpError(403, "no_key_set", CLIENT_BLOCK_MESSAGES.no_key_set);
      if (user.keySetId !== prepared.client.keySetId) {
        throw new HttpError(409, "conflict", "Набор ключей сменился — повторите запуск");
      }
      if (!keySet || !keySet.enabled || keySet.archivedAt) {
        throw new HttpError(403, "key_set_disabled", CLIENT_BLOCK_MESSAGES.key_set_disabled);
      }
      let [settingsRow] = await tx
        .select()
        .from(serviceSettings)
        .where(eq(serviceSettings.id, "global"))
        .for("share");
      if (!settingsRow) {
        await tx
          .insert(serviceSettings)
          .values({
            id: "global",
            usdPer1000Credits: LEGACY_USD_PER_1000_CREDITS,
            priceMarkup: DEFAULT_PRICE_MARKUP,
            elevenlabsPrices: {},
            updatedAt: now,
          })
          .onConflictDoNothing();
        [settingsRow] = await tx
          .select()
          .from(serviceSettings)
          .where(eq(serviceSettings.id, "global"))
          .for("share");
      }
      const settings = toServiceSettings(settingsRow);
      const freshAccess = accessFromKeySetRow(keySet, settings, prepared.client.access.fake === true);
      const freshProvider = routeForLaunch(freshAccess, prepared.target);
      if (!freshProvider) {
        throw new HttpError(503, "unavailable", "Эта модель сейчас недоступна. Выберите другую");
      }
      if (freshProvider !== provider) {
        throw new HttpError(409, "conflict", "Набор ключей обновился — повторите запуск");
      }
      const preparedVersion = prepared.client.access.elevenlabs?.prices.version ?? ELEVENLABS_PRICES.version;
      const freshVersion = freshAccess.elevenlabs?.prices.version ?? ELEVENLABS_PRICES.version;
      const elevenlabsPricingChanged = freshVersion !== preparedVersion;
      if (elevenlabsPricingChanged) {
        let recalculated: { priceTotal: number; priceVersion: string } | undefined;
        try {
          recalculated = prepared.priceAtSettings?.(1, freshAccess);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
        }
        const nextTotal = recalculated?.priceTotal ?? priceTotal;
        const nextVersion = recalculated?.priceVersion ?? prepared.priceVersion;
        if (!Number.isSafeInteger(nextTotal) || nextTotal < 1 || nextTotal > MAX_CREDITS_INT) {
          throw new HttpError(503, "unavailable", "Эта настройка сейчас недоступна. Выберите другую");
        }
        if (nextTotal !== priceTotal || nextVersion !== prepared.priceVersion) {
          throw priceChanged(nextTotal, nextVersion);
        }
      }
      await assertRoomForWorks(deps, tx, userId, count);

      const [generation] = await tx.insert(generations).values({
        id: newId(), providerTaskId: newProviderTaskId(), provider: "elevenlabs", keySetId: prepared.client.keySetId, priceMarkup: prepared.client.markup,
        userId, clientId, requestHash, kind: prepared.kind, prompt: prepared.prompt, modelId, params: prepared.params, count,
        pricePerImage: prepared.pricePerImage, priceTotal, priceVersion: prepared.priceVersion,
        deadlineAt: new Date(now.getTime() + prepared.timeoutMs), sourceResultId: record.sourceResultId ?? null, createdAt: now,
      }).onConflictDoNothing({ target: [generations.userId, generations.clientId] }).returning();
      if (!generation) return null;

      const variants = await tx.insert(results).values(
        Array.from({ length: count }, (_, variantIndex) => ({
          id: newId(), generationId: generation.id, userId, kind: prepared.kind, variantIndex,
          width: prepared.pending.width, height: prepared.pending.height, durationMs: prepared.pending.durationMs ?? null, createdAt: now,
        })),
      ).returning();
      if (prepared.links.length) {
        await references.lockForGeneration(tx, userId, prepared.links.map((l) => l.referenceId));
        await tx.insert(generationReferences).values(prepared.links.map((l) => ({ generationId: generation.id, ...l })));
      }
      const { balance } = await credits.charge(deps, tx, { userId, generationId: generation.id, amount: priceTotal });
      const imgParams = generation.params.kind !== "video" ? generation.params : null;
      const items = variants.sort((a, b) => a.variantIndex - b.variantIndex).map((result) => toFeedItem(deps.config, {
        result, prompt: generation.prompt, modelId: generation.modelId,
        transparent: imgParams?.background === "transparent", upscaleFactor: imgParams?.upscale?.factor ?? null,
        upscaleLevel: imgParams?.upscale?.level ?? null, sourceResultId: generation.sourceResultId, brushEdit: imgParams?.edit !== undefined,
      }, now));
      tx.afterCommit(() => items.forEach((item) => deps.bus.publish(userId, { type: "result", data: { ...item, clientId: generation.clientId } })));
      return { generation, items, balance };
    });

    if (!created) return existingOutcome(deps, sameRequestOrThrow((await findByClientId(deps.db, userId, clientId))!, requestHash));
    return { created: true, response: { generation: { id: created.generation.id, status: created.generation.status, priceTotal, createdAt: created.generation.createdAt.toISOString() }, results: created.items, balance: created.balance } };
  } catch (error) {
    if (error instanceof InsufficientCreditsError) {
      throw new HttpError(402, "insufficient_credits", "Не хватает кредитов", { balance: error.balance, price: error.price, available: error.available });
    }
    throw error;
  }
}
