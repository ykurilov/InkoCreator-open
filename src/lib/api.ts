import type { ApiError } from "@shared/api/common";
import { readApiError } from "@shared/api/payloads";
import { announceAccessEnded, isAccessEndedCode } from "./access-ended";
import { loadUser, loginUrl } from "./auth-client";
import { holdStaleReload } from "./staleBuildReload";

export class ApiRequestError extends Error {
  constructor(readonly status: number, readonly body: ApiError) { super(body.message); }
  get code() { return this.body.error; }
}

export class IncompleteResponseError extends Error {
  constructor() { super("Ответ пришёл не целиком. Попробуйте ещё раз"); }
}

let sessionUserId: string | null = null;
export const rememberSessionUser = (id: string) => { sessionUserId = id; };

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
const offline = (error: unknown): never => {
  if (error instanceof SyntaxError) throw new IncompleteResponseError();
  throw error instanceof TypeError ? new TypeError("Нет связи. Проверьте интернет и попробуйте ещё раз") : error;
};

function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return start();
  const aborted = () => abortReason(signal);
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    start().then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function recoverSession(signal?: AbortSignal | null): Promise<boolean> {
  const user = await loadUser(signal ? { signal } : {}).catch((failure: unknown) => {
    if (signal?.aborted) throw failure;
    throw new ApiRequestError(503, { error: "unavailable", message: "Вход сейчас не работает. Попробуйте через минуту" });
  });
  if (signal?.aborted) throw abortReason(signal);
  if (user && sessionUserId && user.id !== sessionUserId) { location.reload(); return new Promise<never>(() => {}); }
  if (user) return true;
  location.assign(loginUrl());
  return new Promise<never>(() => {});
}

export const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => (await apiWithStatus<T>(path, init)).data;
export const quietApi = async <T>(path: string, init: RequestInit = {}): Promise<T> => (await request<T>(path, init, false)).data;

export async function apiWithStatus<T>(path: string, init: RequestInit = {}): Promise<{ data: T; status: number }> {
  if ((init.method ?? "GET").toUpperCase() === "GET") return request<T>(path, init);
  const release = holdStaleReload();
  try { return await request<T>(path, init); } finally { release(); }
}

async function request<T>(path: string, init: RequestInit, recover = true): Promise<{ data: T; status: number }> {
  const send = () => fetch(path, { credentials: "include", ...init, headers: { accept: "application/json", ...init.headers } }).catch(offline);
  let response = await send();
  if (recover && response.status === 401 && (await untilAborted(() => recoverSession(init.signal), init.signal))) response = await untilAborted(send, init.signal);
  if (!response.ok) {
    const parsed = readApiError(await response.json().catch(() => null));
    const error = new ApiRequestError(response.status, parsed ?? { error: "internal", message: "Что-то пошло не так. Попробуйте ещё раз" });
    if (response.status === 403 && isAccessEndedCode(error.code)) announceAccessEnded(error.code);
    throw error;
  }
  if (response.status === 204) return { data: undefined as T, status: 204 };
  return { data: (await response.json().catch(offline)) as T, status: response.status };
}

export const isApiError = (error: unknown, code: string): error is ApiRequestError => error instanceof ApiRequestError && error.code === code;
