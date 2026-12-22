import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { clientAddressOf } from "../http/client-address.ts";
import { rateLimiterOf } from "../http/rate-limit.ts";
import { logError } from "./log.ts";

// POST /api/client-errors — необработанные исключения страницы, в тот же журнал. Ответ всегда 204: странице
// нечего делать с отказом. Сверх лимита частоты отчёты молча отбрасываются.

const HOUR = 60 * 60_000;
const LIMITS = {
  perAddress: { limit: 30, windowMs: HOUR },
  total: { limit: 600, windowMs: HOUR },
};

const reportSchema = z.object({
  kind: z.enum(["error", "rejection"]),
  name: z.string().max(100).optional(),
  message: z.string().max(1000),
  stack: z.string().max(4000).optional(),
  source: z.string().max(500).optional(),
  line: z.number().int().nonnegative().optional(),
  column: z.number().int().nonnegative().optional(),
  page: z.string().max(300).optional(),
});

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/client-errors", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.body(null, 204) }), async (c) => {
    const limiter = rateLimiterOf(deps);
    if (!limiter.take(`client-errors:${clientAddressOf(c, deps.config)}`, LIMITS.perAddress).ok) return c.body(null, 204);
    if (!limiter.take("client-errors", LIMITS.total).ok) return c.body(null, 204);
    const parsed = reportSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.body(null, 204);
    const report = parsed.data;
    const user = await access.currentUser(c, deps).catch(() => null);
    const error = new Error(report.message);
    error.name = report.name ?? (report.kind === "rejection" ? "UnhandledRejection" : "Error");
    error.stack = report.stack ?? "";
    logError("browser.unhandled", error, {
      module: "browser",
      userId: user?.id ?? null,
      details: { kind: report.kind, page: report.page, source: report.source, line: report.line, column: report.column, userAgent: c.req.header("user-agent")?.slice(0, 200) },
    });
    return c.body(null, 204);
  });
};
