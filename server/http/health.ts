import { pingDatabase } from "../db/client.ts";
import type { ModuleRoutes } from "../deps.ts";

/**
 * GET /api/health — проверка «копия готова» для выкладки. 200 — только когда база доступна и копия не уходит;
 * после SIGTERM — 503 со status "draining", хотя запросы копия ещё обслуживает (docs/zero-downtime-contract.md).
 */
export const routes: ModuleRoutes = (app, deps) => {
  app.get("/api/health", async (c) => {
    const db = (await pingDatabase(deps.db)) ? "ok" : "error";
    const status = deps.lifecycle?.draining ? "draining" : "ready";
    const ok = db === "ok" && status === "ready";
    return c.json({ ok, db, status }, ok ? 200 : 503);
  });
};
