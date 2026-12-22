import type { ImageEditResponse } from "@shared/api/image-edit";
import type { FeedItem } from "@shared/api/feed";
import { api, ApiRequestError, isApiError } from "@/lib/api";
import type { ImageEdit } from "./draft";

export const SAVE_TIMEOUT_MS = 30_000;
export type SaveAttempt = { key: string; clientId: string; maybeSaved: boolean };

export function nextAttempt(previous: SaveAttempt | null, edit: unknown): SaveAttempt {
  const key = JSON.stringify(edit);
  if (previous?.key === key) return previous;
  if (previous?.maybeSaved) return { ...previous, key };
  return { key, clientId: crypto.randomUUID(), maybeSaved: false };
}

class EarlierSaveError extends Error {}
export class EarlierSaveLanded extends EarlierSaveError {
  constructor() { super("Прошлое «Сохранить» всё-таки сработало — та правка уже в ленте. Чтобы сохранить и эту, нажмите «Сохранить» ещё раз"); }
}
export class EarlierSaveFailed extends EarlierSaveError {
  constructor() { super("Правка не сохранилась. Нажмите «Сохранить» ещё раз"); }
}
export class EarlierSavePending extends EarlierSaveError {
  constructor() { super("Прошлое «Сохранить» ещё сохраняется — та правка уже в ленте. Когда она сохранится, нажмите «Сохранить» ещё раз, чтобы сохранить и эту"); }
}
export class EarlierSaveUnknown extends EarlierSaveError {
  constructor() { super("Прошлое «Сохранить» могло сработать — проверьте ленту. Чтобы сохранить эту правку, нажмите «Сохранить» ещё раз"); }
}

const earlierSaveError = (status: unknown): Error =>
  status === "failed" ? new EarlierSaveFailed() : status === "pending" ? new EarlierSavePending() : status === "ready" ? new EarlierSaveLanded() : new EarlierSaveUnknown();

export const isEarlierSave = (failure: unknown) => failure instanceof EarlierSaveError;

export const sendImageEdit = (sourceResultId: string, edit: ImageEdit, attempt: SaveAttempt, timeoutMs = SAVE_TIMEOUT_MS): Promise<FeedItem> =>
  sendSave("/api/image-edits", { headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: attempt.clientId, sourceResultId, ...edit }) }, attempt, timeoutMs);

export async function sendSave(path: string, init: { headers: Record<string, string>; body: string }, attempt: SaveAttempt, timeoutMs = SAVE_TIMEOUT_MS): Promise<FeedItem> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const { result } = await api<ImageEditResponse>(path, { method: "POST", ...init, signal: deadline.signal });
    if (result.status === "failed") throw new EarlierSaveFailed();
    return result;
  } catch (failure) {
    if (deadline.signal.aborted) throw new Error("Сервер долго не отвечает. Попробуйте ещё раз — если правка уже сохранилась, копии не будет");
    if (attempt.maybeSaved && isApiError(failure, "idempotency_conflict")) throw earlierSaveError(failure.body.earlierStatus);
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

export function attemptAfter(attempt: SaveAttempt, failure: unknown): SaveAttempt | null {
  if (failure instanceof EarlierSavePending) return attempt;
  if (isEarlierSave(failure) || isApiError(failure, "earlier_deleted")) return null;
  return failure instanceof ApiRequestError && failure.status < 500 ? attempt : { ...attempt, maybeSaved: true };
}

export type SaveGateInput = {
  nothingToSave: boolean;
  saving: boolean;
  waitsFont: boolean;
  waitsAreas: boolean;
};

export function saveGate({ nothingToSave, saving, waitsFont, waitsAreas }: SaveGateInput): { disabled: boolean; tip: string } {
  const disabled = nothingToSave || saving || waitsFont || waitsAreas;
  const tip = waitsAreas
    ? "Подождите: ищется область выделения"
    : nothingToSave
      ? "Пока ничего не изменено"
      : waitsFont
        ? "Подождите: загружается шрифт подписей"
        : "Появится в ленте новой работой, исходная останется";
  return { disabled, tip };
}
