/** Шаблон LIKE «содержит текст»: % и _ в поиске — обычные символы, а не шаблон. */
export function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}
