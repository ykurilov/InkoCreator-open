// Модуль error-log: единый журнал ошибок сервера (docs/error-log.md). Вход — logError / logWarning.

export {
  configureErrorLog,
  flushErrorLog,
  flushErrorLogSync,
  isClientGone,
  logError,
  logInfo,
  logWarning,
  noteRequestUser,
  requestScope,
} from "./log.ts";
export type { LogFields } from "./record.ts";
export { routes } from "./routes.ts";
