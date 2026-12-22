// Запись в журнал (файл или stderr) и AsyncLocalStorage контекста запроса.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { createJournal, type Journal } from "./journal.ts";
import { buildRecord, type LogFields, type LogLevel, type RequestSnapshot } from "./record.ts";

let journal: Journal | null = null;
let instance: string | undefined;

export function configureErrorLog(options?: { dir: string; instance: string }): void {
  journal = options ? createJournal(options) : null;
  instance = options?.instance;
}

export const flushErrorLog = (): Promise<void> => journal?.flush() ?? Promise.resolve();
export const flushErrorLogSync = (): void => { journal?.flushSync(); };
export const logError = (event: string, error?: unknown, fields?: LogFields): void => write("error", event, error, fields);
export const logWarning = (event: string, error?: unknown, fields?: LogFields): void => write("warn", event, error, fields);
export const logInfo = (event: string, detail?: unknown, fields?: LogFields): void => write("info", event, detail, fields);

function write(level: LogLevel, event: string, error: unknown, fields: LogFields | undefined): void {
  try {
    const scope = scopes.getStore();
    const context: RequestSnapshot | undefined = scope
      ? { requestId: scope.requestId, route: `${scope.context.req.method} ${scope.context.req.routePath}`, userId: scope.userId }
      : undefined;
    const record = buildRecord({ level, event, error, fields, context, instance, now: new Date() });
    if (journal) journal.write(record);
    else process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {}
}

type RequestScope = { requestId: string; context: Context; userId?: string };
const scopes = new AsyncLocalStorage<RequestScope>();

export const requestScope = (): MiddlewareHandler => (c, next) => scopes.run({ requestId: randomUUID(), context: c }, next);
export function noteRequestUser(userId: string): void {
  const scope = scopes.getStore();
  if (scope) scope.userId = userId;
}

const CLIENT_GONE_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET"]);
export function isClientGone(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && CLIENT_GONE_CODES.has(code);
}
