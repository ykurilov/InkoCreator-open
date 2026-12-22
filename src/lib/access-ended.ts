// Доступ закрыт админом или кончился срок: любой запрос, узнавший об этом, сообщает студии, и она показывает экран окончания доступа.

export const ACCESS_ENDED_EVENT = "inko:access-ended";
export type AccessEndedCode = "access_blocked" | "access_expired";

export const isAccessEndedCode = (code: unknown): code is AccessEndedCode => code === "access_blocked" || code === "access_expired";

export function announceAccessEnded(code: AccessEndedCode) {
  globalThis.dispatchEvent?.(new CustomEvent(ACCESS_ENDED_EVENT, { detail: code }));
}
