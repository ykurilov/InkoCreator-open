import type { MiddlewareHandler } from "hono";
import { HttpError } from "./errors.ts";

const crossSite = () => new HttpError(403, "forbidden", "Запрос с чужого сайта отклонён");

/**
 * Защита от подделки запросов с чужих сайтов. Cookie сессии и так SameSite=Lax (чужой сайт не пришлёт её
 * в POST), а это — второй слой: меняющий запрос к /api с чужим Origin или с пометкой браузера cross-site
 * отклоняется. Свой адрес сверяется по хосту (Host, либо X-Forwarded-Host от Nginx при TRUST_PROXY=1, либо PUBLIC_BASE_URL):
 * за прокси схема у сервера и у браузера разная. Запросы без Origin и Sec-Fetch-Site — не из браузера
 * (вебхук поставщика, скрипты) — проходят: cookie браузера у них нет.
 */
export function rejectCrossSiteWrites(publicBaseUrl?: string, trustProxy = false): MiddlewareHandler {
  const publicHost = publicBaseUrl ? new URL(publicBaseUrl).host : null;
  return async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    const origin = c.req.header("origin");
    if (origin !== undefined) {
      let originHost: string | null = null;
      try {
        originHost = origin === "null" ? null : new URL(origin).host;
      } catch {
        originHost = null;
      }
      const rawForwarded = trustProxy ? c.req.header("x-forwarded-host") : undefined;
      const forwardedHost = rawForwarded?.split(",")[0]?.trim() || undefined;
      const ownHosts = [new URL(c.req.url).host, c.req.header("host"), forwardedHost, publicHost].filter(Boolean);
      if (!originHost || !ownHosts.includes(originHost)) throw crossSite();
    } else if (c.req.header("sec-fetch-site") === "cross-site") {
      throw crossSite();
    }
    return next();
  };
}
