import { createAttemptStore, loadStoredAttempt, removeStoredAttempt, saveStoredAttempt, type AttemptRecord, type AttemptStorage } from "./admin-ui";

export type GrantAttempt = AttemptRecord;
type GrantAttemptInput = { userId: string; amount: number; reason: string; expiresAt?: string | null };
export type AttemptScope = "grant" | "debit";

const storageKey = (userId: string, scope: AttemptScope) => `inko.admin.${scope}-attempt.${userId}`;

export function grantAttempt(previous: GrantAttempt | null, input: GrantAttemptInput): GrantAttempt {
  const key = JSON.stringify([input.userId, input.amount, input.reason, ...(input.expiresAt ? [input.expiresAt] : [])]);
  return previous?.key === key ? previous : { key, clientId: crypto.randomUUID() };
}

export const loadGrantAttempt = (storage: AttemptStorage, userId: string, scope: AttemptScope = "grant") =>
  loadStoredAttempt(storage, storageKey(userId, scope));

export const saveGrantAttempt = (storage: AttemptStorage, userId: string, attempt: GrantAttempt, scope: AttemptScope = "grant") =>
  saveStoredAttempt(storage, storageKey(userId, scope), attempt);

export const forgetGrantAttempt = (storage: AttemptStorage, userId: string, scope: AttemptScope = "grant") =>
  removeStoredAttempt(storage, storageKey(userId, scope));

export const grantAttempts = (storage: AttemptStorage, scope: AttemptScope = "grant") =>
  createAttemptStore<GrantAttemptInput>(storage, (id) => storageKey(id, scope), (input) => input.userId, grantAttempt);
