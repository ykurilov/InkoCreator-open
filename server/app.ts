import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import type { App, AppDeps } from "./deps.ts";
import { requestScope } from "./error-log/index.ts";
import { rejectCrossSiteWrites } from "./http/csrf.ts";
import { errorResponse, HttpError } from "./http/errors.ts";
import { mountRoutes } from "./http/routes.ts";

/** Адреса загрузки файлов: у каждого свой предел тела под размер файла. */
const FILE_UPLOADS = /^\/api\/(references|svg-layers)$/;

/**
 * Сборка приложения без запуска: так его используют и сервер, и интеграционные тесты (app.request).
 */
export function createApp(
  deps: AppDeps,
  options: {
    mountStatic?: (app: App, deps: AppDeps) => void;
    /** Слои перед адресами модулей (браузерные тесты: медленная база). */
    beforeRoutes?: (app: App) => void;
  } = {},
): App {
  const app: App = new Hono();
  // Id запроса для журнала ошибок — до всех остальных слоёв.
  app.use(requestScope());
  app.onError((error, c) => errorResponse(c, error));
  // Код клиента и JSON сжимаются (код ≈ в 3 раза меньше). Картинки и поток событий SSE фильтр пропускает.
  app.use(compress());
  // Тело JSON-адреса читается в память целиком: предел с запасом над самым большим честным.
  // Загрузки файлов multipart — со своими пределами в своих модулях.
  const jsonLimit = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: (c) => errorResponse(c, new HttpError(413, "too_large", "Слишком много данных за раз. Сократите текст и попробуйте ещё раз")),
  });
  app.use("/api/*", (c, next) => (FILE_UPLOADS.test(c.req.path) ? next() : jsonLimit(c, next)));
  app.use("/api/*", rejectCrossSiteWrites(deps.config.publicBaseUrl, deps.config.trustProxy));
  options.beforeRoutes?.(app);
  mountRoutes(app, deps);
  app.all("/api/*", (c) => c.json({ error: "not_found", message: "Не найдено" }, 404));
  options.mountStatic?.(app, deps);
  return app;
}
