// Кэшированное чтение сессии для раздачи файлов /files/*.
import type { Context } from "hono";
import type { SessionUser } from "@shared/api/common";
import type { AppDeps } from "../deps.ts";
import { accessState } from "./accounts.ts";
import { readSession, toSessionUser } from "./middleware.ts";
import { sessionToken } from "./sessions.ts";

const VIEWER_TTL_MS = 10_000;
const VIEWER_LIMIT = 10_000;

type InvalidationFilter = { onlySession?: string; exceptSession?: string };
type PendingInvalidation = { userId: string; filter?: InvalidationFilter };

type CachedViewer = {
  viewer: Promise<SessionUser | null>;
  userId?: string;
  sessionId?: string;
  accessUntil?: number | null;
  until: number;
  inFlight: boolean;
  pendingInvalidations?: PendingInvalidation[];
};

const memory = new WeakMap<AppDeps, Map<string, CachedViewer>>();

function matchesInvalidation(entry: Pick<CachedViewer, "userId" | "sessionId">, userId: string, filter?: InvalidationFilter): boolean {
  if (entry.userId !== userId) return false;
  if (filter?.onlySession !== undefined && entry.sessionId !== filter.onlySession) return false;
  if (filter?.exceptSession !== undefined && entry.sessionId === filter.exceptSession) return false;
  return true;
}

function cacheOf(deps: AppDeps): Map<string, CachedViewer> {
  let known = memory.get(deps);
  if (!known) {
    known = new Map();
    memory.set(deps, known);
    if (typeof deps.bus?.subscribeAll === "function") {
      deps.bus.subscribeAll((userId, event) => {
        if (event.type === "signed-out") invalidateViewerUser(deps, userId, event.data);
      });
    }
  }
  return known;
}

export function invalidateViewer(deps: AppDeps, token: string | null | undefined): void {
  if (!token) return;
  memory.get(deps)?.delete(token);
}

export function invalidateViewerUser(
  deps: AppDeps,
  userId: string,
  filter?: InvalidationFilter,
): void {
  const known = memory.get(deps);
  if (!known) return;
  for (const [token, entry] of known) {
    if (entry.inFlight) {
      // Не удаляем слепо чужие записи в полёте — проверяем userId/sessionId по завершении findViewer.
      (entry.pendingInvalidations ??= []).push({ userId, ...(filter ? { filter } : {}) });
      continue;
    }
    if (matchesInvalidation(entry, userId, filter)) {
      known.delete(token);
    }
  }
}

async function readFreshViewer(c: Context, deps: AppDeps): Promise<SessionUser | null> {
  const session = await readSession(c, deps);
  if (!session || accessState(session.user, deps.clock.now()) !== "open") return null;
  return toSessionUser(session.user);
}

async function findViewer(
  c: Context,
  deps: AppDeps,
  known: Map<string, CachedViewer>,
  token: string,
  entry: CachedViewer,
): Promise<SessionUser | null> {
  try {
    const session = await readSession(c, deps);
    if (!session) return null;
    entry.userId = session.user.id;
    entry.sessionId = session.id;
    if (accessState(session.user, deps.clock.now()) !== "open") {
      if (entry.pendingInvalidations?.some((inv) => matchesInvalidation(entry, inv.userId, inv.filter))) {
        if (known.get(token) === entry) known.delete(token);
      }
      return null;
    }
    entry.accessUntil = session.user.accessUntil?.getTime() ?? null;
    if (entry.pendingInvalidations?.some((inv) => matchesInvalidation(entry, inv.userId, inv.filter))) {
      if (known.get(token) === entry) known.delete(token);
    }
    return toSessionUser(session.user);
  } finally {
    entry.inFlight = false;
    entry.pendingInvalidations = undefined;
  }
}

export async function fileViewer(c: Context, deps: AppDeps): Promise<SessionUser | null> {
  const token = sessionToken(c);
  if (!token) return null;
  const known = cacheOf(deps);
  const now = deps.clock.now().getTime(), remembered = known.get(token);
  let entry: CachedViewer;
  if (remembered && remembered.until > now && (remembered.accessUntil == null || remembered.accessUntil > now)) {
    entry = remembered;
  } else {
    if (known.size >= VIEWER_LIMIT) known.clear();
    entry = { viewer: Promise.resolve(null), until: now + VIEWER_TTL_MS, inFlight: true };
    entry.viewer = findViewer(c, deps, known, token, entry);
    known.set(token, entry);
    entry.viewer.catch(() => { if (known.get(token) === entry) known.delete(token); });
  }
  const viewer = await entry.viewer;
  if (known.get(token) !== entry) {
    return readFreshViewer(c, deps);
  }
  return viewer;
}

export const mayViewFile = (viewer: SessionUser, key: string) => viewer.role === "admin" || key.startsWith(`u/${viewer.id}/`);
