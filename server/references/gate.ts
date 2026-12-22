// Общий ограничитель параллельных загрузок референсов (REST /api/references и клиентский MCP).
import type { AppDeps } from "../deps.ts";
import { createLimiter, type Limiter } from "../files/limiter.ts";
import { HttpError } from "../http/errors.ts";
import { assertUploadsNotFullBeforeParse } from "./room.ts";

export const UPLOAD_LIMITS = { global: 4, perUser: 2, maxPendingGlobal: 32, maxPendingPerUser: 16 } as const;
export const UPLOAD_RATE_LIMIT_RETRY_AFTER_SECONDS = 5;

type UploadGate = {
  globalLimiter: Limiter;
  globalPending: number;
  userLimiters: Map<string, Limiter>;
  userPending: Map<string, number>;
};

const uploadGates = new WeakMap<AppDeps, UploadGate>();

function gateOf(deps: AppDeps): UploadGate {
  let gate = uploadGates.get(deps);
  if (!gate) {
    gate = { globalLimiter: createLimiter(UPLOAD_LIMITS.global), globalPending: 0, userLimiters: new Map(), userPending: new Map() };
    uploadGates.set(deps, gate);
  }
  return gate;
}

export async function withUploadGate<T>(
  deps: AppDeps,
  userId: string,
  estimatedBytes: number | null,
  run: () => Promise<T>,
): Promise<T> {
  const gate = gateOf(deps);
  const userCount = gate.userPending.get(userId) ?? 0;
  if (gate.globalPending >= UPLOAD_LIMITS.maxPendingGlobal || userCount >= UPLOAD_LIMITS.maxPendingPerUser) {
    throw new HttpError(429, "rate_limited", "Слишком много одновременных загрузок. Повторите чуть позже", {
      retryAfterSeconds: UPLOAD_RATE_LIMIT_RETRY_AFTER_SECONDS,
    });
  }
  gate.globalPending += 1;
  gate.userPending.set(userId, userCount + 1);
  let userLimiter = gate.userLimiters.get(userId);
  if (!userLimiter) {
    userLimiter = createLimiter(UPLOAD_LIMITS.perUser);
    gate.userLimiters.set(userId, userLimiter);
  }
  try {
    await assertUploadsNotFullBeforeParse(deps, userId, estimatedBytes);
    return await userLimiter(() => gate.globalLimiter(run));
  } finally {
    gate.globalPending -= 1;
    const left = (gate.userPending.get(userId) ?? 1) - 1;
    if (left <= 0) {
      gate.userPending.delete(userId);
      gate.userLimiters.delete(userId);
    } else {
      gate.userPending.set(userId, left);
    }
  }
}
