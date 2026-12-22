// Поиск модели по названию и описанию. Каталог — пара десятков строк: ищем прямо в браузере.

const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** Нижний регистр, ё → е, без пробелов, точек, дефисов и прочих знаков. */
export function normalizeSearch(text: string): string {
  return text.toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}\p{N}]+/gu, "");
}

/** «клинг» → «kling», «гпт» → «gpt», «минимакс» → «minimax»: так набирают латинские названия по-русски. */
function toLatin(word: string): string {
  return word
    .replaceAll("кс", "x")
    .split("")
    .map((char) => CYRILLIC_TO_LATIN[char] ?? char)
    .join("");
}

/**
 * Модели, в названии или описании которых есть каждое слово запроса. Пустой запрос — все.
 * Сначала те, где всё нашлось в названии: «нано банана» — это сами Nano Banana, а не модель, что с ними сравнивают.
 */
export function searchModels<T extends { name: string; note: string }>(models: readonly T[], query: string): T[] {
  const words = query.split(/\s+/).map(normalizeSearch).filter(Boolean);
  if (words.length === 0) return [...models];
  const has = (text: string) => words.every((word) => text.includes(word) || text.includes(toLatin(word)));
  const byName = models.filter((model) => has(normalizeSearch(model.name)));
  const byNote = models.filter((model) => !byName.includes(model) && has(normalizeSearch(`${model.name} ${model.note}`)));
  return [...byName, ...byNote];
}
