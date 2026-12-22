import type { Context } from "hono";
import type { AppDeps } from "../deps.ts";

// Внешний адрес студии: из настроек, а без них — по запросу (тесты, локальный запуск).

/** Адрес студии из настроек; нет настроек — null. */
export function configuredBaseUrl(deps: AppDeps): string | null {
  const configured = deps.config.publicBaseUrl;
  return configured ? configured.replace(/\/+$/, "") : null;
}

export function baseUrlOf(deps: AppDeps, c: Context): string {
  return configuredBaseUrl(deps) ?? new URL(c.req.url).origin.replace(/\/+$/, "");
}
