const DAY_MS = 24 * 60 * 60_000;
const URGENT_DAYS = 3;
const shortDateFormat = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit" });

export type VideoRetentionNotice = { date: string; text: string; shortText: string; urgent: boolean };

export const formatVideoExpiryDate = (iso: string): string => shortDateFormat.format(new Date(iso));

export function videoDaysLeft(expiresAtIso: string, nowMs = Date.now()): number {
  const expiresMs = Date.parse(expiresAtIso);
  return Number.isFinite(expiresMs) ? Math.max(0, Math.ceil((expiresMs - nowMs) / DAY_MS)) : 0;
}

export function videoRetentionNotice(expiresAtIso: string | null | undefined, nowMs = Date.now()): VideoRetentionNotice | null {
  if (!expiresAtIso || !Number.isFinite(Date.parse(expiresAtIso))) return null;
  const date = formatVideoExpiryDate(expiresAtIso);
  return { date, text: `Хранится до ${date} — скачайте заранее`, shortText: `До ${date}`, urgent: videoDaysLeft(expiresAtIso, nowMs) <= URGENT_DAYS };
}

export function formatVideoRetentionDays(days: number): string {
  const mod100 = days % 100;
  const mod10 = days % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${days} дней`;
  return mod10 === 1 ? `${days} день` : mod10 >= 2 && mod10 <= 4 ? `${days} дня` : `${days} дней`;
}
