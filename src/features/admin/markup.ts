// Наценка в полях админки: «1,5» или «1.5»; пусто — общая.

export type MarkupInput = { ok: true; value: number | null } | { ok: false; error: string };

export const MARKUP_RANGE_ERROR = "Число от 0,1 до 100";

export function parseMarkup(text: string): MarkupInput {
  const trimmed = text.trim().replace(",", ".");
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0.1 || value > 100) return { ok: false, error: MARKUP_RANGE_ERROR };
  return { ok: true, value };
}

export const markupText = (value: number | null): string => (value === null ? "" : String(value).replace(".", ","));
