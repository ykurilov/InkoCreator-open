import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/payloads";
import { AUDIO_ONLY_IN_VIDEO_MODE } from "./checks";

const DAY_MS = 24 * 60 * 60 * 1000;
const FULL = { image: "Картинок больше не влезет", video: "Роликов больше не влезет", audio: "Аудио больше не влезет" } as const;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export type WorkPick = { id: string; kind: "image" | "video" | "audio"; fileExpired?: boolean };
export type WorkSlots = { image: number; video: number; audio?: number };

export function dayLabel(createdAt: string, now: Date): string {
  const date = new Date(createdAt);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days === 0) return "Сегодня";
  if (days === 1) return "Вчера";
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("ru-RU", { day: "numeric", month: "long", ...(sameYear ? {} : { year: "numeric" }) }).replace(/\s*г\.$/, "");
}

export function groupByDay<T extends { createdAt: string }>(items: T[], now: Date): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = dayLabel(item.createdAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

export const togglePick = <T extends WorkPick>(picked: T[], item: T): T[] =>
  picked.some((p) => p.id === item.id) ? picked.filter((p) => p.id !== item.id) : [...picked, item];

export function pickBlock(item: WorkPick, picked: WorkPick[], slots: WorkSlots, videoBlock: string | null, audioBlock: string | null = AUDIO_ONLY_IN_VIDEO_MODE): string | null {
  if (picked.some((p) => p.id === item.id)) return null;
  if (item.kind === "video" && item.fileExpired) return VIDEO_EXPIRED_MESSAGE;
  if (item.kind === "video" && videoBlock) return videoBlock;
  if (item.kind === "audio" && audioBlock) return audioBlock;
  return picked.filter((p) => p.kind === item.kind).length < (slots[item.kind] ?? 0) ? null : FULL[item.kind];
}
