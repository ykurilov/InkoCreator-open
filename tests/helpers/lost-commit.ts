/**
 * База, у которой транзакция проходит, а ответ на COMMIT теряется: запись в базе есть, код получает ошибку.
 * `loseNext()` — потерять ответ следующей транзакции; без вызова база работает как обычно.
 */
export function lostCommitDb<T extends object>(db: T): { db: T; loseNext: () => void } {
  let lose = false;
  const wrapped = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "transaction") {
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (lose) {
            lose = false;
            throw new Error("связь оборвалась на COMMIT");
          }
          return result;
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db: wrapped, loseNext: () => (lose = true) };
}
