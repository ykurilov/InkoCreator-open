import type { QueryClient } from "@tanstack/react-query";
import { prefetchOpenedWork } from "@/features/viewer/prefetch";

// Данные раздела, которые берутся заранее через общий QueryClient: параллельно с загрузкой кода раздела, а не после неё.
// Запросы тихие: при 401 они сдаются молча, вход восстановит обычный запрос, когда человек откроет раздел.
// Разделы без своих данных (настройки: тема, модели из стартового ответа) ничего не просят.

/** Адрес работы в просмотре: /r/<id>. */
const OPENED_WORK = /^\/r\/([^/?#]+)/;

export async function prefetchSectionData(client: QueryClient, path: string): Promise<void> {
  const work = OPENED_WORK.exec(path);
  if (work) await prefetchOpenedWork(client, work[1]!);
}
