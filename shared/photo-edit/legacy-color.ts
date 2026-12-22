// Работы «Цвет и свет» до редактора 018: в params.color — изменённые ползунки старого набора.
// Их файлы готовы и не пересчитываются; здесь только подписи для подробностей работы. Старая математика
// (shared/color.ts) уходит вместе с переходом на новый движок, подписи остаются.

export const LEGACY_COLOR_CONTROLS = [
  { id: "exposure", label: "Яркость" },
  { id: "contrast", label: "Контраст" },
  { id: "highlights", label: "Светлые участки" },
  { id: "shadows", label: "Тени" },
  { id: "midtones", label: "Средние тона" },
  { id: "temperature", label: "Тепло" },
  { id: "tint", label: "Оттенок" },
  { id: "saturation", label: "Насыщенность" },
  { id: "clarity", label: "Чёткость" },
  { id: "sharpness", label: "Резкость" },
] as const;

export type LegacyColorControlId = (typeof LEGACY_COLOR_CONTROLS)[number]["id"];
export type LegacyColor = Partial<Record<LegacyColorControlId, number>>;

/** Строки подробностей старой правки: подпись и значение «+12» / «−8», только изменённые, в порядке ползунков. */
export function legacyColorRows(color: LegacyColor | undefined): { id: LegacyColorControlId; label: string; value: string }[] {
  if (!color) return [];
  return LEGACY_COLOR_CONTROLS.filter((control) => color[control.id]).map((control) => {
    const value = color[control.id]!;
    return { id: control.id, label: control.label, value: value > 0 ? `+${value}` : `−${-value}` };
  });
}
