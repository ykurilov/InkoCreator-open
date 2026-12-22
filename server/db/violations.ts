// Ошибки ограничений Postgres (в том числе обёрнутые Drizzle в cause).

function hasCode(error: unknown, code: string): boolean {
  for (let current = error as { code?: string; cause?: unknown } | undefined; current; current = current.cause as typeof current) {
    if (current.code === code) return true;
  }
  return false;
}

/** Нарушение внешнего ключа: ссылка на строку, которой нет. */
export const isForeignKeyViolation = (error: unknown): boolean => hasCode(error, "23503");

/** Нарушение уникальности: такая строка уже есть. */
export const isUniqueViolation = (error: unknown): boolean => hasCode(error, "23505");
