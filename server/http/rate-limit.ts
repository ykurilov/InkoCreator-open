import type { Context } from "hono";
import type { AppDeps, Clock } from "../deps.ts";
import { errorResponse, HttpError } from "./errors.ts";

// Лимиты частоты запросов: скользящее окно в памяти процесса.
// Отказ ничего не стоит пользователю: кредиты не трогаются, запрос можно повторить позже.

export type RateLimit = { limit: number; windowMs: number };

export type RateDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export type RateLimiter = { take(key: string, rule: RateLimit): RateDecision };

type Hits = Map<string, { times: number[]; until: number }>;

/** hits — только для тестов: подсчитать обходы записей. */
export function createRateLimiter(clock: Clock, hits: Hits = new Map()): RateLimiter {
  // У ключа — свои вызовы и срок, до которого они нужны: уборка по чужому окну не стирает часовые окна.
  // Уборка — когда ключей стало вдвое больше, чем после прошлой: при живых ключах вызов не обходит их все.
  let cleanupAt = 1000;
  return {
    take(key, { limit, windowMs }) {
      const now = clock.now().getTime();
      const entry = hits.get(key) ?? { times: [], until: 0 };
      entry.times = entry.times.filter((at) => at > now - windowMs);
      if (entry.times.length >= limit) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.times[0]! + windowMs - now) / 1000)) };
      }
      // В карту — только с вызовом: пустая запись не ждёт общей уборки.
      hits.set(key, entry);
      entry.times.push(now);
      entry.until = Math.max(entry.until, now + windowMs);
      if (hits.size > cleanupAt) {
        for (const [other, { until }] of hits) if (until <= now) hits.delete(other);
        cleanupAt = Math.max(1000, hits.size * 2);
      }
      return { ok: true };
    },
  };
}

const limiters = new WeakMap<AppDeps, RateLimiter>();

/** Один счётчик на приложение: в тестах у каждого приложения свой и свои часы. */
export function rateLimiterOf(deps: AppDeps): RateLimiter {
  let limiter = limiters.get(deps);
  if (!limiter) {
    limiter = createRateLimiter(deps.clock);
    limiters.set(deps, limiter);
  }
  return limiter;
}

/** 429 с Retry-After, если лимит исчерпан; иначе null. */
export function rateLimited(deps: AppDeps, c: Context, key: string, rule: RateLimit): Response | null {
  const decision = rateLimiterOf(deps).take(key, rule);
  if (decision.ok) return null;
  const response = errorResponse(c, new HttpError(429, "rate_limited", "Слишком часто. Повторите чуть позже"));
  response.headers.set("Retry-After", String(decision.retryAfterSeconds));
  return response;
}
