// Маршруты клиентского MCP: /mcp (Bearer, Stateless Streamable HTTP) и /api/mcp-token (сессия + CSRF).
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { hasMcpAccess } from "@shared/api/common";
import * as access from "../access/index.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { noteRequestUser } from "../error-log/index.ts";
import { clientAddressOf } from "../http/client-address.ts";
import { forbidden } from "../http/errors.ts";
import { handleMcpMessage, jsonRpcError } from "./protocol.ts";
import { authenticateBearer, getTokenStatus, issueToken, revokeToken, type AuthenticatedMcpUser } from "./tokens.ts";

const MCP_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
const WWW_AUTHENTICATE_BEARER = 'Bearer realm="inkocreator-mcp"';
export const MCP_AUTH_FAIL_LIMIT = 30;
export const MCP_AUTH_FAIL_WINDOW_MS = 5 * 60 * 1000;

type AuthFailureTracker = {
  hits: Map<string, number[]>;
  cleanupAt: number;
};

const authFailureTrackers = new WeakMap<AppDeps, AuthFailureTracker>();

function authTrackerOf(deps: AppDeps): AuthFailureTracker {
  let tracker = authFailureTrackers.get(deps);
  if (!tracker) {
    tracker = { hits: new Map(), cleanupAt: 1000 };
    authFailureTrackers.set(deps, tracker);
  }
  return tracker;
}

function checkMcpAuthRateLimit(deps: AppDeps, ip: string): number | null {
  const tracker = authTrackerOf(deps);
  const now = deps.clock.now().getTime();
  const times = tracker.hits.get(ip);
  if (!times || times.length === 0) return null;
  const recent = times.filter((at) => at > now - MCP_AUTH_FAIL_WINDOW_MS);
  if (recent.length === 0) {
    tracker.hits.delete(ip);
    return null;
  }
  if (recent.length !== times.length) tracker.hits.set(ip, recent);
  if (recent.length >= MCP_AUTH_FAIL_LIMIT) {
    return Math.max(1, Math.ceil((recent[0]! + MCP_AUTH_FAIL_WINDOW_MS - now) / 1000));
  }
  return null;
}

function recordMcpAuthFailure(deps: AppDeps, ip: string): void {
  const tracker = authTrackerOf(deps);
  const now = deps.clock.now().getTime();
  const recent = (tracker.hits.get(ip) ?? []).filter((at) => at > now - MCP_AUTH_FAIL_WINDOW_MS);
  recent.push(now);
  tracker.hits.set(ip, recent);
  if (tracker.hits.size > tracker.cleanupAt) {
    for (const [key, list] of tracker.hits) {
      if (!list.some((at) => at > now - MCP_AUTH_FAIL_WINDOW_MS)) tracker.hits.delete(key);
    }
    tracker.cleanupAt = Math.max(1000, tracker.hits.size * 2);
  }
}

const noStore: MiddlewareHandler = async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
  c.res.headers.set("Cache-Control", "no-store");
};

async function requireMcpBearer(c: Context, deps: AppDeps): Promise<AuthenticatedMcpUser | Response> {
  const ip = clientAddressOf(c, deps.config);
  const retryAfter = checkMcpAuthRateLimit(deps, ip);
  if (retryAfter !== null) {
    c.header("Retry-After", String(retryAfter));
    return c.json({ error: "rate_limited", message: "Слишком много неудачных попыток аутентификации. Повторите позже" }, 429);
  }

  const user = await authenticateBearer(deps, c.req.header("authorization"));
  if (!user) {
    recordMcpAuthFailure(deps, ip);
    c.header("WWW-Authenticate", WWW_AUTHENTICATE_BEARER);
    return c.json({ error: "unauthorized", message: "Требуется действительный Bearer-токен MCP" }, 401);
  }
  noteRequestUser(user.id);
  return user;
}

export function clientMcpRoutes(onLaunched: () => void): ModuleRoutes {
  const mcpLimit = bodyLimit({
    maxSize: MCP_BODY_LIMIT_BYTES,
    onError: (c) => c.json(jsonRpcError(null, -32600, "Запрос слишком большой (максимум 32 МБ)"), 413),
  });

  return (app, deps) => {
    app.use("/api/mcp-token", noStore);
    app.use("/mcp", noStore);

    // REST-управление личным MCP-ключом в кабинете клиента (защищено сессией и CSRF из /api/*).
    app.get("/api/mcp-token", access.requireUser(deps), async (c) => {
      if (!hasMcpAccess(c.var.user)) throw forbidden("Доступ к ИИ-агенту (MCP) не подключён");
      return c.json(await getTokenStatus(deps, c.var.user.id, c.req.url, c.req.raw.headers));
    });
    app.post("/api/mcp-token", access.requireUser(deps), async (c) => {
      if (!hasMcpAccess(c.var.user)) throw forbidden("Доступ к ИИ-агенту (MCP) не подключён");
      return c.json(await issueToken(deps, c.var.user.id, c.req.url, c.req.raw.headers, { sessionId: c.var.session.id }), 201);
    });
    app.delete("/api/mcp-token", access.requireUser(deps), async (c) => {
      if (!hasMcpAccess(c.var.user)) throw forbidden("Доступ к ИИ-агенту (MCP) не подключён");
      await revokeToken(deps, c.var.user.id);
      return c.body(null, 204);
    });

    // Stateless Streamable HTTP MCP на /mcp.
    app.post(
      "/mcp",
      async (c, next) => {
        const auth = await requireMcpBearer(c, deps);
        if (auth instanceof Response) return auth;
        c.set("user", { id: auth.id, email: auth.email, name: auth.name, role: auth.role, mcpEnabled: true });
        c.set("session", { id: "mcp", accessUntil: auth.accessUntil });
        return next();
      },
      mcpLimit,
      async (c) => {
        const rawBody = await c.req.text();
        const outcome = await handleMcpMessage(rawBody, {
          deps,
          userId: c.var.user.id,
          accessUntil: c.var.session.accessUntil,
          requestUrl: c.req.url,
          requestHeaders: c.req.raw.headers,
          signal: c.req.raw.signal,
          onLaunched,
        });
        if (outcome.status === 202) return c.body(null, 202);
        return c.json(outcome.body, outcome.status);
      },
    );

    app.delete("/mcp", async (c) => {
      const auth = await requireMcpBearer(c, deps);
      if (auth instanceof Response) return auth;
      return c.body(null, 204);
    });

    app.all("/mcp", (c) => {
      c.header("Allow", "POST, DELETE");
      return c.json({ error: "method_not_allowed", message: "Используйте POST /mcp (Stateless Streamable HTTP MCP)" }, 405);
    });
  };
}
