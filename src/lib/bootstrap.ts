import type { QueryClient } from "@tanstack/react-query";
import type { SessionUser } from "@shared/api/common";
import type { ExpiringCreditsDto } from "@shared/api/credits";
import type { FeedPage } from "@shared/api/feed";
import type { PublicCatalog } from "@shared/catalog-core";
import type { ModelSetsDto } from "@shared/model-sets";
import { REFERENCE_LIMITS } from "@shared/limits";
import type { PublicVideoCatalog } from "@shared/video-types";
import { readApiError } from "@shared/api/payloads";
import { primeFeed } from "@/features/feed/cache";
import { ApiRequestError } from "./api";
import { takeInlineBootstrap } from "./inline-bootstrap";
import { keepVisit } from "./visit";

export type Bootstrap = {
  user: SessionUser;
  balance: number;
  expiring: ExpiringCreditsDto;
  catalog: PublicCatalog & { video: PublicVideoCatalog };
  feed: FeedPage;
  limits: typeof REFERENCE_LIMITS;
  videoRetentionDays?: number;
  modelSets: ModelSetsDto;
  generationBlocked?: { code: "no_key_set" | "key_set_disabled" | "key_set_unavailable"; message: string };
  eventId?: string;
};

export const queryKeys = {
  bootstrap: ["bootstrap"] as const,
  user: ["user"] as const,
  balance: ["balance"] as const,
  expiring: ["expiring-credits"] as const,
  catalog: ["catalog"] as const,
  modelSets: ["model-sets"] as const,
};

let firstLoad = true;
let firstPending: Promise<Bootstrap> | null = null;
type StudioCatalog = Bootstrap["catalog"];
let catalogGuard: ((catalog: StudioCatalog) => StudioCatalog) | null = null;

export const fetchBootstrap = (): Promise<Bootstrap> => loadBootstrap();
export const fetchBootstrapUntil = (signal: AbortSignal): Promise<Bootstrap> => loadBootstrap(signal);
export const guardCatalogsWith = (guard: (catalog: StudioCatalog) => StudioCatalog) => { catalogGuard = guard; };

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

function loadBootstrap(signal?: AbortSignal): Promise<Bootstrap> {
  if (firstPending) return signal ? untilAborted(firstPending, signal) : firstPending;
  if (!firstLoad) return requestBootstrap(false, signal).then(guarded);
  firstLoad = false;
  const pending = loadFirst();
  firstPending = pending;
  const release = () => { if (firstPending === pending) firstPending = null; };
  pending.then(release, release);
  return signal ? untilAborted(pending, signal) : pending;
}

async function loadFirst(): Promise<Bootstrap> {
  const inline = await takeInlineBootstrap();
  if (inline && "parkedStart" in inline) return guarded(await requestBootstrap(false, undefined, inline.parkedStart));
  const hasPreload = typeof document !== "undefined" && document.querySelector('link[rel="preload"][href="/api/bootstrap"]') !== null;
  return guarded((inline as Bootstrap | null) ?? (await requestBootstrap(hasPreload)));
}

async function requestBootstrap(fromPreload: boolean, signal?: AbortSignal, parkedStart?: string): Promise<Bootstrap> {
  const init: RequestInit = fromPreload ? { credentials: "include", mode: "cors", signal } : { credentials: "include", cache: "no-store", signal };
  const response = await fetch(parkedStart ? `/api/bootstrap?start=${encodeURIComponent(parkedStart)}` : "/api/bootstrap", init);
  if (!response.ok) {
    const parsed = readApiError(await response.json().catch(() => null));
    throw new ApiRequestError(response.status, parsed ?? { error: "internal", message: "Что-то пошло не так. Попробуйте ещё раз" });
  }
  return (await response.json()) as Bootstrap;
}

function guarded(data: Bootstrap): Bootstrap {
  keepVisit();
  return data.catalog && catalogGuard ? { ...data, catalog: catalogGuard(data.catalog) } : data;
}

export function primeCache(client: QueryClient, data: Bootstrap) {
  client.setQueryData(queryKeys.bootstrap, data);
  client.setQueryData(queryKeys.user, data.user);
  client.setQueryData(queryKeys.balance, data.balance);
  client.setQueryData(queryKeys.expiring, data.expiring);
  client.setQueryData(queryKeys.catalog, data.catalog);
  client.setQueryData(queryKeys.modelSets, data.modelSets);
  primeFeed(client, data.feed);
}
