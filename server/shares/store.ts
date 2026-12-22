// Хранилище публикаций работ (work_shares).
import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";
import { SHARE_NOT_FROM_STUDIO, SHARE_NOT_READY, SHARE_PATH_PREFIX, type AdminShare, type ShareStatus } from "@shared/api/shares";
import { accessState } from "../access/accounts.ts";
import { results, users, workShares } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { studioFileUrl } from "../files/index.ts";
import { invalid, notFound } from "../http/errors.ts";
import { madeInStudio } from "./origin.ts";

const ADMIN_LIST_LIMIT = 100;
const newToken = () => randomBytes(16).toString("base64url");
export const shareUrlOf = (baseUrl: string, token: string) => `${baseUrl}${SHARE_PATH_PREFIX}${token}`;
const isActive = () => isNull(workShares.unpublishedAt);

async function ownWork(deps: AppDeps, userId: string, resultId: string) {
  const [row] = await deps.db
    .select({ status: results.status, fileExpiredAt: results.fileExpiredAt })
    .from(results)
    .where(and(eq(results.id, resultId), eq(results.userId, userId), isNull(results.deletedAt)));
  if (!row) throw notFound();
  return row;
}

async function activeTokenOf(deps: AppDeps, resultId: string): Promise<string | null> {
  const [row] = await deps.db.select({ token: workShares.token }).from(workShares).where(and(eq(workShares.resultId, resultId), isActive()));
  return row?.token ?? null;
}

export async function shareStatus(deps: AppDeps, baseUrl: string, userId: string, resultId: string): Promise<ShareStatus> {
  const work = await ownWork(deps, userId, resultId);
  if (work.status !== "ready") return { publishable: false, reason: SHARE_NOT_READY, url: null };
  const token = await activeTokenOf(deps, resultId);
  if (token) return { publishable: true, reason: null, url: shareUrlOf(baseUrl, token) };
  if (work.fileExpiredAt !== null) return { publishable: false, reason: VIDEO_EXPIRED_MESSAGE, url: null };
  return (await madeInStudio(deps.db, resultId))
    ? { publishable: true, reason: null, url: null }
    : { publishable: false, reason: SHARE_NOT_FROM_STUDIO, url: null };
}

export async function publishWork(deps: AppDeps, baseUrl: string, userId: string, resultId: string): Promise<ShareStatus> {
  const status = await shareStatus(deps, baseUrl, userId, resultId);
  if (!status.publishable) throw invalid([{ path: "id", message: status.reason ?? SHARE_NOT_FROM_STUDIO }]);
  if (status.url) return status;
  await deps.db.insert(workShares).values({ token: newToken(), resultId, userId, createdAt: deps.clock.now() }).onConflictDoNothing();
  const token = await activeTokenOf(deps, resultId);
  if (!token) throw notFound();
  return { publishable: true, reason: null, url: shareUrlOf(baseUrl, token) };
}

export async function unpublishWork(deps: AppDeps, userId: string, resultId: string): Promise<void> {
  await ownWork(deps, userId, resultId);
  await deps.db.update(workShares).set({ unpublishedAt: deps.clock.now(), unpublishedBy: "owner" })
    .where(and(eq(workShares.resultId, resultId), eq(workShares.userId, userId), isActive()));
}

export type PublishedWork = {
  token: string; userId: string; kind: "image" | "video"; width: number; height: number;
  originalKey: string | null; previewKey: string | null; fileExpired: boolean;
};

export async function publishedWork(deps: AppDeps, token: string): Promise<PublishedWork | null> {
  const [row] = await deps.db
    .select({
      token: workShares.token, userId: workShares.userId, ownerAccess: users.access, ownerAccessUntil: users.accessUntil,
      kind: results.kind, status: results.status, width: results.width, height: results.height,
      originalKey: results.originalKey, previewKey: results.previewKey, fileExpiredAt: results.fileExpiredAt,
    })
    .from(workShares)
    .innerJoin(results, eq(results.id, workShares.resultId))
    .innerJoin(users, eq(users.id, workShares.userId))
    .where(and(eq(workShares.token, token), isActive(), isNull(results.deletedAt)));
  if (!row || row.status !== "ready" || accessState({ access: row.ownerAccess, accessUntil: row.ownerAccessUntil }, deps.clock.now()) !== "open") return null;
  const fileExpired = row.fileExpiredAt !== null;
  if ((!fileExpired && !row.originalKey) || (fileExpired && !row.previewKey)) return null;
  return { token: row.token, userId: row.userId, kind: row.kind, width: row.width, height: row.height, originalKey: row.originalKey, previewKey: row.previewKey, fileExpired };
}

export async function adminShares(deps: AppDeps, baseUrl: string): Promise<AdminShare[]> {
  const rows = await deps.db
    .select({ token: workShares.token, createdAt: workShares.createdAt, kind: results.kind, thumbKey: results.thumbKey, authorId: workShares.userId, authorEmail: users.email })
    .from(workShares)
    .innerJoin(results, eq(results.id, workShares.resultId))
    .innerJoin(users, eq(users.id, workShares.userId))
    .where(and(isActive(), isNull(results.deletedAt)))
    .orderBy(desc(workShares.createdAt))
    .limit(ADMIN_LIST_LIMIT);
  return rows.map((r) => ({
    token: r.token, url: shareUrlOf(baseUrl, r.token), kind: r.kind,
    thumbUrl: r.thumbKey ? studioFileUrl(r.thumbKey) : null, authorId: r.authorId, authorEmail: r.authorEmail, createdAt: r.createdAt.toISOString(),
  }));
}

export async function adminUnpublish(deps: AppDeps, token: string): Promise<void> {
  const taken = await deps.db.update(workShares).set({ unpublishedAt: deps.clock.now(), unpublishedBy: "admin" })
    .where(and(eq(workShares.token, token), isActive())).returning({ token: workShares.token });
  if (!taken.length) throw notFound();
}
