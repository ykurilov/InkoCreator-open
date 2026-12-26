import type { QueryClient } from "@tanstack/react-query";
import { joinReasons } from "@shared/join-reasons";
import type { LaunchRequest, LaunchResponse, VideoLaunchRequest } from "@shared/api/generations";
import { qualityResolutions, type PublicCatalog, type PublicModel } from "@shared/catalog-core";
import { modelPromptIssue, promptForModel } from "@shared/model-mentions";
import { priceOf } from "@shared/price-calc";
import { prependPending } from "@/features/feed/cache";
import { startSendingWhenReady, type SendingDraft } from "@/features/feed/sending-store";
import { apiWithStatus, ApiRequestError, IncompleteResponseError, isApiError } from "@/lib/api";
import { fetchBootstrapUntil, queryKeys, type Bootstrap } from "@/lib/bootstrap";
import { wirePromptOf, type WirePrompt } from "./mentions";
import { withSettings, type PromptSettings, type PromptState, type StudioCatalog } from "./store";
import { resolveVideoPlan, tryVideoPlanOf } from "./video-draft";
import type { VideoPlan } from "@shared/video-plan";

type VideoStudioCatalog = Required<StudioCatalog>;
const hasVideo = (catalog: StudioCatalog): catalog is VideoStudioCatalog => catalog.video !== undefined && catalog.video.models.length > 0;

const imagePrompt = (state: PromptState): WirePrompt => wirePromptOf(state.prompt, state, state.references.map((r) => r.id), ["image"]);
const imageModelPrompt = (state: PromptState, prompt: string): string =>
  promptForModel(state.modelId, prompt.trim(), { frames: 0, images: state.references.length, videos: 0 });
export const imageWirePrompt = (state: PromptState): string => {
  const prompt = imagePrompt(state);
  return prompt.ok ? imageModelPrompt(state, prompt.prompt) : state.prompt;
};

function videoModelPrompt(state: PromptState, modelId: string, plan: VideoPlan, prompt: string): string {
  const { send } = plan;
  const sent = state.references.filter((r) => send.references.includes(r.id));
  const videos = sent.filter((r) => r.kind === "video").length;
  const audios = sent.filter((r) => r.kind === "audio").length;
  return promptForModel(modelId, prompt.trim(), {
    frames: Number(!!send.first) + Number(!!send.last),
    images: sent.length - videos - audios,
    videos,
    audios,
  });
}

export function promptIssueOf(state: PromptState, catalog: StudioCatalog): string | null {
  if (state.mode === "video") {
    if (!hasVideo(catalog)) return null;
    const resolved = resolveVideoPlan(state.video, catalog);
    if (!resolved) return null;
    const prompt = wirePromptOf(state.prompt, state, resolved.plan.send.references);
    return prompt.ok ? modelPromptIssue(resolved.model.id, videoModelPrompt(state, resolved.model.id, resolved.plan, prompt.prompt)) : prompt.message;
  }
  const prompt = imagePrompt(state);
  return prompt.ok ? modelPromptIssue(state.modelId, imageModelPrompt(state, prompt.prompt)) : prompt.message;
}

export const UNPRICED_SETTING = "Нет цены для такого сочетания";
export const LAUNCH_REPEATED_NOTICE = "Этот запуск уже дошёл до сервера в прошлый раз — работа в ленте, кредиты списаны один раз. Нужна ещё одна такая же — запустите снова";
export const LAUNCH_REPEATED_FAILED_NOTICE = "Этот запуск уже дошёл до сервера в прошлый раз, но завершился ошибкой — кредиты вернулись. Можно запустить снова";
export const LAUNCH_REPEATED_PARTIAL_NOTICE = "Этот запуск уже дошёл до сервера в прошлый раз — работа в ленте, кредиты списаны один раз, а за невышедшие варианты вернулись. Нужна ещё одна такая же — запустите снова";
export const LAUNCH_RETRY_MS = 60_000;

export function repeatedLaunchNotice(results: ReadonlyArray<{ status: string }>): string {
  if (results.length > 0 && results.every((r) => r.status === "failed")) return LAUNCH_REPEATED_FAILED_NOTICE;
  if (results.some((r) => r.status === "failed")) return LAUNCH_REPEATED_PARTIAL_NOTICE;
  return LAUNCH_REPEATED_NOTICE;
}

const referencesPriced = (modelId: string, count: number, catalog: PublicCatalog) => {
  const model = catalog.models.find((m) => m.id === modelId);
  return model && model.maxReferences === 0 ? 0 : count;
};

function imageUnitPrice(settings: PromptSettings, state: PromptState, catalog: PublicCatalog): number | null {
  try {
    return priceOf({
      model: settings.modelId, quality: settings.quality,
      resolution: settings.resolution, aspect: settings.aspect,
      referenceCount: referencesPriced(settings.modelId, state.references.length, catalog),
    }, catalog.markup, catalog.priceTable);
  } catch { return null; }
}

export function priceTotalOf(state: PromptState, catalog: PublicCatalog): number | null {
  const perImage = imageUnitPrice(state, state, catalog);
  return perImage === null ? null : perImage * state.count;
}

export function lowestPriceOf(model: PublicModel, catalog: PublicCatalog): number | null {
  const qualities = model.qualities.length > 0 ? model.qualities.map((q) => q.id) : [undefined];
  const prices = qualities.flatMap((quality) =>
    qualityResolutions(model, quality).flatMap((resolution) =>
      model.aspects.flatMap((aspect) => {
        try { return [priceOf({ model: model.id, quality, resolution, aspect, referenceCount: 0 }, catalog.markup, catalog.priceTable)]; }
        catch { return []; }
      }),
    ),
  );
  return prices.length > 0 ? Math.min(...prices) : null;
}

export const variantPriceOf = (state: PromptState, patch: Partial<PromptSettings>, catalog: PublicCatalog): number | null =>
  imageUnitPrice(withSettings(state, patch, catalog), state, catalog);

export const settingUnavailable = (state: PromptState, patch: Partial<PromptSettings>, catalog: PublicCatalog): string | null =>
  variantPriceOf(state, patch, catalog) === null ? UNPRICED_SETTING : null;

export type RunBlocker = { reason: "settings" | "mention" | "references" | "credits" | "prompt" | "uploading"; text: string; shown: boolean };

export function runBlockerOf(input: {
  settingsMessage: string | null; mentionIssue: string | null; referencesBlocked: boolean; enough: boolean;
  creditsText: string; promptMissing: boolean; uploading: string | null;
}): RunBlocker | null {
  if (input.settingsMessage !== null) return { reason: "settings", text: input.settingsMessage, shown: true };
  if (input.mentionIssue !== null) return { reason: "mention", text: input.mentionIssue, shown: true };
  if (input.referencesBlocked) return { reason: "references", text: "Уберите лишние референсы", shown: true };
  if (!input.enough) return { reason: "credits", text: input.creditsText, shown: true };
  if (input.promptMissing) return { reason: "prompt", text: "Опишите, что создать", shown: false };
  if (input.uploading !== null) return { reason: "uploading", text: input.uploading, shown: false };
  return null;
}

export function videoPriceTotalOf(state: PromptState, catalog: StudioCatalog): number | null {
  if (!hasVideo(catalog)) return null;
  return tryVideoPlanOf(state.video, catalog)?.price.total ?? null;
}

export type VideoRunBlocker = "empty_prompt" | "frame_rejected";
export function videoRunBlocker(state: PromptState, catalog: StudioCatalog): VideoRunBlocker | null {
  if (!hasVideo(catalog)) return null;
  const plan = tryVideoPlanOf(state.video, catalog);
  if (!plan) return null;
  if (!plan.canLaunch) return "frame_rejected";
  return plan.promptRequired && state.prompt.trim().length === 0 ? "empty_prompt" : null;
}

export type LaunchResult =
  | { ok: true; notice?: string; joined?: true }
  | { ok: false; message: string; reason?: "insufficient_credits"; joined?: true };

const PRICE_REFRESH_MS = 10_000;
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 5000;
const GATEWAY_STATUSES = new Set([502, 503, 504]);
const isConnectionFailure = (error: unknown) =>
  error instanceof TypeError || error instanceof IncompleteResponseError ||
  (error instanceof ApiRequestError && GATEWAY_STATUSES.has(error.status) && error.code !== "unavailable");

class LaunchTimeout extends Error {
  constructor() { super("Сервер долго не отвечает. Повторите сейчас с теми же настройками — если запуск уже дошёл, второй раз не спишем"); }
}

async function sendLaunch(path: string, body: object): Promise<{ data: LaunchResponse; status: number }> {
  const json = JSON.stringify(body);
  const deadline = Date.now() + LAUNCH_RETRY_MS;
  const expiry = new AbortController();
  const timer = setTimeout(() => expiry.abort(), LAUNCH_RETRY_MS);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await apiWithStatus<LaunchResponse>(path, { method: "POST", headers: { "content-type": "application/json" }, body: json, signal: expiry.signal });
      } catch (error) {
        if (expiry.signal.aborted) throw new LaunchTimeout();
        const wait = Math.min(RETRY_FIRST_MS * 2 ** attempt, RETRY_MAX_MS);
        if (!isConnectionFailure(error) || Date.now() + wait > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  } finally { clearTimeout(timer); }
}

type LaunchDraft = { expectedPrice: number; [key: string]: unknown };
type SharedClientId = { clientId: string; launches: number; sending: number; reused: boolean; succeeded: boolean };
type LostEntry = { clientId: string; at: number };
const LOST_LAUNCHES_KEY = "yk-lost-launches";
const LOST_LAUNCHES_MAX = 5;
const LOST_LAUNCH_MS = 5 * 60_000;
const lostLaunchesByKey = new Map<string, Map<string, LostEntry>>();
const launchesInFlight = new Map<string, Promise<LaunchResult>>();
const clientIdsInFlight = new Map<string, SharedClientId>();
const askedOf = (path: string, { expectedPrice: _price, ...asked }: LaunchDraft) => `${path} ${JSON.stringify(asked)}`;

function lostLaunchesKey(client: QueryClient): string {
  const user =
    client.getQueryData<{ id?: string }>(queryKeys.user)
    ?? client.getQueryData<{ user?: { id?: string } }>(queryKeys.bootstrap)?.user;
  return user?.id ? `${LOST_LAUNCHES_KEY}:${user.id}` : LOST_LAUNCHES_KEY;
}

function pruneLost(map: Map<string, LostEntry>, now: number): boolean {
  let changed = false;
  for (const [key, entry] of map) {
    if (now - entry.at >= LOST_LAUNCH_MS) {
      map.delete(key);
      changed = true;
    }
  }
  while (map.size > LOST_LAUNCHES_MAX) {
    map.delete(map.keys().next().value!);
    changed = true;
  }
  return changed;
}

function readStoredLost(storageKey: string): Map<string, LostEntry> | null {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage || typeof storage.getItem !== "function") return null;
    const raw = storage.getItem(storageKey);
    const map = new Map<string, LostEntry>();
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return map;
    const now = Date.now();
    for (const item of parsed) {
      if (
        Array.isArray(item)
        && typeof item[0] === "string"
        && item[1]
        && typeof item[1].clientId === "string"
        && typeof item[1].at === "number"
        && Number.isFinite(item[1].at)
        && now - item[1].at < LOST_LAUNCH_MS
      ) {
        map.set(item[0], { clientId: item[1].clientId, at: item[1].at });
      }
    }
    pruneLost(map, now);
    return map;
  } catch {
    return null;
  }
}

function writeStoredLost(storageKey: string, map: Map<string, LostEntry>): void {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    if (map.size === 0) storage.removeItem(storageKey);
    else storage.setItem(storageKey, JSON.stringify([...map.entries()]));
  } catch { /* приватный режим, SSR или запрет записи */ }
}

function lostMapFor(storageKey: string): Map<string, LostEntry> {
  let map = lostLaunchesByKey.get(storageKey);
  if (!map) {
    map = readStoredLost(storageKey) ?? new Map();
    lostLaunchesByKey.set(storageKey, map);
  }
  if (pruneLost(map, Date.now())) writeStoredLost(storageKey, map);
  return map;
}

function rememberLost(storageKey: string, asked: string, clientId: string): void {
  const map = lostMapFor(storageKey);
  map.delete(asked);
  map.set(asked, { clientId, at: Date.now() });
  pruneLost(map, Date.now());
  writeStoredLost(storageKey, map);
}

function forgetLost(storageKey: string, asked: string, clientId: string): void {
  const map = lostMapFor(storageKey);
  if (map.get(asked)?.clientId === clientId) {
    map.delete(asked);
    writeStoredLost(storageKey, map);
  }
}

let catalogRefresh: Promise<void> | null = null;
function refreshCatalog(client: QueryClient): Promise<void> {
  catalogRefresh ??= (async () => {
    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), PRICE_REFRESH_MS);
    const fresh = await fetchBootstrapUntil(expiry.signal).catch(() => null).finally(() => clearTimeout(timer));
    if (fresh) {
      client.setQueryData(queryKeys.catalog, fresh.catalog);
      client.setQueryData<Bootstrap>(queryKeys.bootstrap, (cur) => (cur ? { ...cur, ...fresh, catalog: fresh.catalog } : fresh));
    }
  })().finally(() => (catalogRefresh = null));
  return catalogRefresh;
}

export async function launchGeneration(client: QueryClient, state: PromptState, catalog: StudioCatalog): Promise<LaunchResult> {
  let draft: (Omit<LaunchRequest, "clientId"> | Omit<VideoLaunchRequest, "clientId">) | null;
  if (state.mode === "video") {
    if (!hasVideo(catalog)) return { ok: false, message: "Видео сейчас недоступно" };
    const resolved = resolveVideoPlan(state.video, catalog);
    if (!resolved) return { ok: false, message: "Видео сейчас недоступно" };
    const prompt = wirePromptOf(state.prompt, state, resolved.plan.send.references);
    if (!prompt.ok) return { ok: false, message: prompt.message };
    const { model, plan } = resolved;
    draft = {
      kind: "video", prompt: prompt.prompt, modelId: model.id, duration: plan.chosen.duration,
      resolution: plan.chosen.resolution, aspect: plan.chosen.aspect,
      ...(plan.options.soundToggle ? { sound: plan.chosen.sound === "on" } : {}),
      count: state.video.count,
      ...(plan.send.first ? { firstFrameId: plan.send.first } : {}),
      ...(plan.send.last ? { lastFrameId: plan.send.last } : {}),
      referenceIds: plan.send.references, expectedPrice: plan.price.total,
    };
  } else {
    const prompt = imagePrompt(state);
    if (!prompt.ok) return { ok: false, message: prompt.message };
    const expectedPrice = priceTotalOf(state, catalog);
    draft = expectedPrice === null ? null : {
      prompt: prompt.prompt, modelId: state.modelId,
      ...(state.quality ? { quality: state.quality } : {}),
      ...(state.background ? { background: state.background } : {}),
      resolution: state.resolution, aspect: state.aspect, count: state.count,
      referenceIds: state.references.map((r) => r.id), expectedPrice,
    };
  }
  if (draft === null) return { ok: false, message: "Такое сочетание параметров недоступно" };
  return submitLaunch(client, "/api/generations", draft, "Не хватает кредитов на эту генерацию", {
    kind: state.mode === "video" ? "video" : "image", modelId: draft.modelId, count: draft.count, aspect: draft.aspect,
  });
}

export function submitLaunch(client: QueryClient, path: string, draft: LaunchDraft, insufficientMessage: string, sending?: SendingDraft): Promise<LaunchResult> {
  const asked = askedOf(path, draft);
  const inFlightKey = `${asked} ${draft.expectedPrice}`;
  const running = launchesInFlight.get(inFlightKey);
  if (running) return running.then((r) => ({ ...r, joined: true }));
  const storageKey = lostLaunchesKey(client);
  let shared = clientIdsInFlight.get(asked);
  if (!shared) {
    const lost = lostMapFor(storageKey).get(asked);
    const reused = lost && Date.now() - lost.at < LOST_LAUNCH_MS ? { clientId: lost.clientId, reused: true } : { clientId: crypto.randomUUID(), reused: false };
    shared = { ...reused, launches: 0, sending: 0, succeeded: false };
    clientIdsInFlight.set(asked, shared);
  }
  shared.launches++;
  const launch = sendOnce(client, path, draft, asked, storageKey, shared, insufficientMessage, sending).finally(() => {
    launchesInFlight.delete(inFlightKey);
    if (--shared.launches === 0) clientIdsInFlight.delete(asked);
  });
  launchesInFlight.set(inFlightKey, launch);
  return launch;
}

async function sendOnce(
  client: QueryClient, path: string, draft: LaunchDraft, asked: string, storageKey: string, shared: SharedClientId, insufficientMessage: string, sendingDraft: SendingDraft | undefined,
): Promise<LaunchResult> {
  const { clientId } = shared;
  const sending = sendingDraft ? await startSendingWhenReady(client, sendingDraft, clientId) : null;
  if (!shared.succeeded) rememberLost(storageKey, asked, clientId);
  shared.sending++;
  try {
    let sent: { data: LaunchResponse; status: number };
    try {
      sent = await sendLaunch(path, { ...draft, clientId });
    } finally {
      shared.sending--;
    }
    const { data: response, status } = sent;
    const joined = shared.succeeded;
    shared.succeeded = true;
    prependPending(client, response.results);
    sending?.settle(response.results);
    forgetLost(storageKey, asked, clientId);
    if (joined) return { ok: true, joined: true };
    return shared.reused && status === 200 ? { ok: true, notice: repeatedLaunchNotice(response.results) } : { ok: true };
  } catch (error) {
    sending?.settle(null);
    if (isApiError(error, "insufficient_credits")) {
      if (shared.sending === 0) forgetLost(storageKey, asked, clientId);
      void client.invalidateQueries({ queryKey: queryKeys.balance });
      return { ok: false, message: insufficientMessage, reason: "insufficient_credits" };
    }
    if (isApiError(error, "price_changed")) {
      if (shared.sending === 0) forgetLost(storageKey, asked, clientId);
      await refreshCatalog(client);
      return { ok: false, message: "Цена изменилась. Проверьте и запустите ещё раз" };
    }
    if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500 && error.status !== 408) {
      if (shared.sending === 0) forgetLost(storageKey, asked, clientId);
      const issues = error.body.issues && joinReasons(error.body.issues.map((i) => i.message));
      return { ok: false, message: issues || error.message };
    }
    if (!shared.succeeded) rememberLost(storageKey, asked, clientId);
    const ownText = (error instanceof ApiRequestError && !isConnectionFailure(error)) || error instanceof IncompleteResponseError || error instanceof LaunchTimeout;
    return { ok: false, message: ownText ? error.message : "Нет связи. Проверьте интернет и попробуйте ещё раз" };
  }
}
