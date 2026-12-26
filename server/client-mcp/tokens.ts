// Личные Bearer-токены клиентского MCP: генерация, хеширование SHA-256, ротация, отзыв и проверка доступа.
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import type { McpTokenCreated, McpTokenStatus } from "@shared/api/mcp-token";
import { accessState } from "../access/index.ts";
import { withTransaction } from "../db/client.ts";
import { newId } from "../db/ids.ts";
import { mcpTokens, sessions, users } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { forbidden, unauthenticated } from "../http/errors.ts";

export const TOKEN_PREFIX = "inko_";
const TOKEN_BYTES = 32;
const TOKEN_DISPLAY_PREFIX_LEN = 13;
const LAST_USED_DEBOUNCE_MS = 60_000;
const BEARER_PATTERN = /^bearer[ \t]+(inko_[A-Za-z0-9_-]{32,128})$/i;

export type AuthenticatedMcpUser = {
  id: string;
  email: string;
  name: string | null;
  role: "user" | "admin";
  accessUntil: Date | null;
};

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function generateRawToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
}

export type OriginHeaders = Headers | { get(name: string): string | null | undefined };

function forwardedOriginOf(requestUrl: string, headers: OriginHeaders): string {
  const parsed = new URL(requestUrl);
  const rawProto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const proto = rawProto === "http" || rawProto === "https" ? `${rawProto}:` : parsed.protocol;

  const rawHost = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (rawHost && !/[\s/\\@]/.test(rawHost)) {
    try {
      const candidate = new URL(`${proto}//${rawHost}`);
      if (candidate.pathname === "/" && !candidate.search && !candidate.hash && !candidate.username && !candidate.password) {
        return candidate.origin.replace(/\/+$/, "");
      }
    } catch {
      // ignore invalid forwarded host
    }
  }
  return `${proto}//${parsed.host}`.replace(/\/+$/, "");
}

export function baseOriginUrl(deps: Pick<AppDeps, "config">, requestUrl: string, headers?: OriginHeaders): string {
  const configured = deps.config.publicBaseUrl?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  if (deps.config.trustProxy && headers) {
    return forwardedOriginOf(requestUrl, headers);
  }
  return new URL(requestUrl).origin.replace(/\/+$/, "");
}

export function mcpEndpointUrl(deps: Pick<AppDeps, "config">, requestUrl: string, headers?: OriginHeaders): string {
  return `${baseOriginUrl(deps, requestUrl, headers)}/mcp`;
}

export function parseBearerHeader(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const match = BEARER_PATTERN.exec(authHeader.trim());
  return match ? match[1]! : null;
}

export async function getTokenStatus(
  deps: Pick<AppDeps, "db" | "config">,
  userId: string,
  requestUrl: string,
  headers?: OriginHeaders,
): Promise<McpTokenStatus> {
  const [row] = await deps.db
    .select({
      prefix: mcpTokens.prefix,
      createdAt: mcpTokens.createdAt,
      lastUsedAt: mcpTokens.lastUsedAt,
    })
    .from(mcpTokens)
    .where(eq(mcpTokens.userId, userId));

  return {
    hasToken: Boolean(row),
    prefix: row?.prefix ?? null,
    createdAt: row?.createdAt.toISOString() ?? null,
    lastUsedAt: row?.lastUsedAt?.toISOString() ?? null,
    mcpUrl: mcpEndpointUrl(deps, requestUrl, headers),
  };
}

export async function issueToken(
  deps: Pick<AppDeps, "db" | "config" | "clock">,
  userId: string,
  requestUrl: string,
  headers?: OriginHeaders,
  options?: { sessionId?: string },
): Promise<McpTokenCreated> {
  const token = generateRawToken();
  const tokenHash = hashToken(token);
  const prefix = token.slice(0, TOKEN_DISPLAY_PREFIX_LEN);
  const now = deps.clock.now();
  const id = newId();

  await withTransaction(deps.db, async (tx) => {
    const [user] = await tx
      .select({
        id: users.id,
        role: users.role,
        mcpEnabled: users.mcpEnabled,
        access: users.access,
        accessUntil: users.accessUntil,
      })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!user || user.access !== "active" || accessState(user, now) !== "open") {
      throw unauthenticated();
    }
    if (options?.sessionId !== undefined) {
      const [session] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.id, options.sessionId), eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
        .limit(1);
      if (!session) {
        throw unauthenticated();
      }
    }
    if (user.role !== "admin" && !user.mcpEnabled) {
      throw forbidden("Доступ к ИИ-агенту (MCP) не подключён");
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inko_mcp_token'), hashtext(${userId}))`);
    await tx
      .insert(mcpTokens)
      .values({ id, userId, tokenHash, prefix, createdAt: now, lastUsedAt: null })
      .onConflictDoUpdate({
        target: mcpTokens.userId,
        set: { id, tokenHash, prefix, createdAt: now, lastUsedAt: null },
      });
  });

  return {
    token,
    prefix,
    createdAt: now.toISOString(),
    mcpUrl: mcpEndpointUrl(deps, requestUrl, headers),
  };
}

export async function revokeToken(deps: Pick<AppDeps, "db">, userId: string): Promise<void> {
  await withTransaction(deps.db, async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inko_mcp_token'), hashtext(${userId}))`);
    await tx.delete(mcpTokens).where(eq(mcpTokens.userId, userId));
  });
}

export async function authenticateBearer(
  deps: Pick<AppDeps, "db" | "clock">,
  authHeader: string | undefined | null,
): Promise<AuthenticatedMcpUser | null> {
  const token = parseBearerHeader(authHeader);
  if (!token) return null;

  const tokenHash = hashToken(token);
  const [row] = await deps.db
    .select({
      tokenId: mcpTokens.id,
      lastUsedAt: mcpTokens.lastUsedAt,
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      mcpEnabled: users.mcpEnabled,
      access: users.access,
      accessUntil: users.accessUntil,
      passwordHash: users.passwordHash,
    })
    .from(mcpTokens)
    .innerJoin(users, eq(mcpTokens.userId, users.id))
    .where(eq(mcpTokens.tokenHash, tokenHash));

  if (!row) return null;

  const now = deps.clock.now();
  if (row.access !== "active" || row.passwordHash === null || accessState(row, now) !== "open") return null;
  if (row.role !== "admin" && !row.mcpEnabled) return null;

  if (row.lastUsedAt === null || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_DEBOUNCE_MS) {
    const cutoff = new Date(now.getTime() - LAST_USED_DEBOUNCE_MS);
    await deps.db
      .update(mcpTokens)
      .set({ lastUsedAt: now })
      .where(sql`${mcpTokens.id} = ${row.tokenId} AND (${mcpTokens.lastUsedAt} IS NULL OR ${mcpTokens.lastUsedAt} <= ${cutoff})`)
      .then(
        () => undefined,
        () => undefined,
      );
  }

  return { id: row.id, email: row.email, name: row.name, role: row.role, accessUntil: row.accessUntil };
}
