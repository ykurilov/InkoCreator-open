export type FeedLayout = "square" | "masonry";
export type FeedView = { layout: FeedLayout; byDate: boolean; size: number };
export type DateGroup<T> = { key: string; title: string; items: T[] };

export const CARD_SIZES = [0, 1, 2, 3, 4] as const;
export const DEFAULT_FEED_VIEW: FeedView = { layout: "masonry", byDate: false, size: 2 };

export const baseColumnsFor = (width: number) => (width < 520 ? 2 : width < 820 ? 3 : width < 1240 ? 4 : 5);
export const columnsForSize = (baseColumns: number, size: number) => Math.max(1, baseColumns + DEFAULT_FEED_VIEW.size - size);
export const columnsFor = (width: number, size: number) => columnsForSize(baseColumnsFor(width), size);
export const serializeFeedView = (view: FeedView) => JSON.stringify(view);

export function parseFeedView(stored: string | null): FeedView {
  let raw: Partial<Record<keyof FeedView, unknown>> = {};
  try {
    const parsed: unknown = stored ? JSON.parse(stored) : null;
    if (parsed && typeof parsed === "object") raw = parsed;
  } catch { /* fallback to defaults */ }
  return {
    layout: raw.layout === "square" || raw.layout === "masonry" ? raw.layout : DEFAULT_FEED_VIEW.layout,
    byDate: typeof raw.byDate === "boolean" ? raw.byDate : DEFAULT_FEED_VIEW.byDate,
    size: CARD_SIZES.includes(raw.size as (typeof CARD_SIZES)[number]) ? (raw.size as number) : DEFAULT_FEED_VIEW.size,
  };
}

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
const dayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
const dayMonthYear = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" });

function dayTitle(date: Date, now: Date): string {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(date) === dayKey(now)) return "Сегодня";
  if (dayKey(date) === dayKey(yesterday)) return "Вчера";
  return date.getFullYear() === now.getFullYear() ? dayMonth.format(date) : dayMonthYear.format(date).replace(/\s*г\.$/, "");
}

export function groupByDate<T extends { createdAt: string }>(items: T[], now: Date): DateGroup<T>[] {
  const groups: DateGroup<T>[] = [];
  let current: DateGroup<T> | undefined;
  for (const item of items) {
    const date = new Date(item.createdAt);
    const key = dayKey(date);
    if (current?.key !== key) {
      current = groups.find((g) => g.key === key);
      if (!current) groups.push((current = { key, title: dayTitle(date, now), items: [] }));
    }
    current.items.push(item);
  }
  return groups;
}
