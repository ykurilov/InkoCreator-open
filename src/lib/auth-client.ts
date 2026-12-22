import type { SessionUser } from "@shared/api/common";
import { announceAccessEnded, isAccessEndedCode } from "./access-ended";

export type { SessionUser };

const SIGN_OUT_ERROR = "Не удалось выйти — проверьте связь и попробуйте ещё раз";

export const loginUrl = (): string => location.pathname + location.search;

export async function loadUser(options: { signal?: AbortSignal } = {}): Promise<SessionUser | null> {
  const res = await fetch("/api/auth/me", { credentials: "same-origin", headers: { accept: "application/json" }, signal: options.signal });
  if (res.ok) return ((await res.json()) as { user: SessionUser }).user;
  if (res.status === 401) return null;
  if (res.status === 403) {
    const code = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    if (isAccessEndedCode(code)) {
      announceAccessEnded(code);
      return null;
    }
  }
  throw new Error("Вход сейчас не работает. Попробуйте ещё раз.");
}

export async function signOut(): Promise<never> {
  let res: Response;
  try {
    res = await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch {
    throw new Error(SIGN_OUT_ERROR);
  }
  if (!res.ok && res.status !== 401) throw new Error(SIGN_OUT_ERROR);
  location.assign("/");
  return new Promise<never>(() => {});
}
