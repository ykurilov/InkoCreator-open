import { createAttemptStore, loadStoredAttempt, removeStoredAttempt, saveStoredAttempt, type AttemptRecord, type AttemptStorage } from "./admin-ui";

export type SplitAttempt = AttemptRecord;
export type SplitAttemptInput = { keySetId: string; totalCredits: number; expiresAt: string | null; reason: string | null; expectedUserIds: [string, string] };

const storageKey = (keySetId: string) => `inko.admin.split-attempt.${keySetId}`;

export function splitAttempt(previous: SplitAttempt | null, input: SplitAttemptInput): SplitAttempt {
  const key = JSON.stringify([input.keySetId, input.totalCredits, input.expiresAt, input.reason, input.expectedUserIds]);
  return previous?.key === key ? previous : { key, clientId: crypto.randomUUID() };
}

export const loadSplitAttempt = (storage: AttemptStorage, keySetId: string) => loadStoredAttempt(storage, storageKey(keySetId));
export const saveSplitAttempt = (storage: AttemptStorage, keySetId: string, attempt: SplitAttempt) => saveStoredAttempt(storage, storageKey(keySetId), attempt);
export const forgetSplitAttempt = (storage: AttemptStorage, keySetId: string) => removeStoredAttempt(storage, storageKey(keySetId));
export const splitAttempts = (storage: AttemptStorage) => createAttemptStore<SplitAttemptInput>(storage, storageKey, (i) => i.keySetId, splitAttempt);
