import { MAX_RATE, creditsPerUnit } from "@shared/credit-display";


export type RateInput = { ok: true; value: number | null } | { ok: false; error: string };

export const markupText = (value: number | null): string => (value === null ? "" : String(value).replace(".", ","));

export const creditRateText = (scale?: number | null) => scale ? markupText(creditsPerUnit(scale)) : "";

export function parseCreditScale(text: string, savedScale?: number | null): RateInput {
  const raw = text.trim().replace(",", ".");
  if (!raw) return { ok: true, value: null };
  const value = Number(raw);
  if (!/^\d+(?:\.\d{1,6})?$/.test(raw) || value <= 0 || value > MAX_RATE)
    return { ok: false, error: "Курс от 0,000001 до 1 000 000, до 6 знаков после запятой" };
  // При правке имени или набора сохраняем точную цену старого клиента.
  return { ok: true, value: savedScale && creditsPerUnit(savedScale) === value ? savedScale : 1 / value };
}
