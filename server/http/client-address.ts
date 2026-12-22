import type { Context } from "hono";

type NodeEnv = { incoming?: { socket?: { remoteAddress?: string } } } | undefined;

/**
 * Адрес клиента для пределов. Заголовку X-Real-IP верим только при TRUST_PROXY=1: тогда сервер стоит за Nginx,
 * а Nginx перезаписывает заголовок адресом клиента (`proxy_set_header X-Real-IP $remote_addr`). Без настройки —
 * адрес сокета: иначе любой клиент подставил бы свой заголовок и обошёл пределы.
 */
export function clientAddressOf(c: Context, options: { trustProxy: boolean }): string {
  if (options.trustProxy) {
    const real = c.req.header("x-real-ip")?.trim();
    if (real) return real;
  }
  // Сокет есть у каждого запроса через @hono/node-server; нет его только у запросов без сети (app.request в тестах).
  return (c.env as NodeEnv)?.incoming?.socket?.remoteAddress ?? "no-socket";
}
