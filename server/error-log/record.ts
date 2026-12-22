// Запись журнала ошибок и вырезание секретов/почт/SQL-параметров.
export type LogLevel = "error" | "warn" | "info";
export type LogFields = {
  module?: string; userId?: string | null; generationId?: string; model?: string; provider?: string;
  credits?: number; costUsd?: number; money?: boolean; details?: Record<string, unknown>;
};
export type RequestSnapshot = { requestId?: string; route?: string; userId?: string };
export type ErrorRecord = {
  time: string; level: LogLevel; event: string; message: string;
  instance?: string; module?: string; route?: string; requestId?: string; userId?: string;
  generationId?: string; model?: string; provider?: string; credits?: number; costUsd?: number;
  money?: true; errorName?: string; code?: string; stack?: string; details?: Record<string, unknown>;
};

const MAX_MESSAGE = 1000, MAX_STACK = 4000, MAX_DETAIL = 300;
const SECRET_KEY = /prompt|token|secret|password|passwd|api_?key|apikey|cookie|e?mail|authorization|session/i;
const HIDDEN = "[скрыто]";

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const safeText = (text: string, max: number) => clip(redact(text.slice(0, max * 2)), max);

function isQueryError(error: Error): boolean {
  const q = error as { query?: unknown; params?: unknown };
  return (typeof q.query === "string" && "params" in q) || error.message.startsWith("Failed query:");
}

function codeOf(error: Error): string | undefined {
  const own = (error as { code?: unknown }).code;
  if (typeof own === "string" || typeof own === "number") return String(own);
  const cause = (error.cause ?? null) as { code?: unknown } | null;
  if (isQueryError(error) && (typeof cause?.code === "string" || typeof cause?.code === "number")) return String(cause.code);
  return undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error && isQueryError(error)) {
    return error.cause === undefined ? "запрос к базе не выполнен" : `запрос к базе не выполнен ← ${messageOf(error.cause)}`;
  }
  if (error instanceof Error) return `${error.message || error.name}${error.cause === undefined ? "" : ` ← ${messageOf(error.cause)}`}`;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error) ?? String(error); } catch { return String(error); }
}

function safeDetails(details: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (SECRET_KEY.test(key) || value === undefined) continue;
    safe[key] = typeof value === "number" || typeof value === "boolean" || value === null
      ? value
      : safeText(typeof value === "string" ? value : messageOf(value), MAX_DETAIL);
  }
  return safe;
}

export function buildRecord(input: {
  level: LogLevel; event: string; error?: unknown; fields?: LogFields; context?: RequestSnapshot; instance?: string; now: Date;
}): ErrorRecord {
  const { error, fields = {}, context = {} } = input;
  const record: ErrorRecord = {
    time: input.now.toISOString(), level: input.level, event: input.event,
    message: safeText(error === undefined ? input.event : messageOf(error), MAX_MESSAGE),
  };
  const optional: Partial<ErrorRecord> = {
    instance: input.instance, module: fields.module, route: context.route, requestId: context.requestId,
    userId: fields.userId ?? context.userId, generationId: fields.generationId, model: fields.model,
    provider: fields.provider, credits: fields.credits, costUsd: fields.costUsd, money: fields.money ? true : undefined,
  };
  if (error instanceof Error) {
    optional.errorName = isQueryError(error) ? "DrizzleQueryError" : error.name;
    optional.code = codeOf(error);
    const frames = (error.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
    if (frames.length) optional.stack = clip([`${optional.errorName}: ${record.message}`, ...frames.map(redact)].join("\n"), MAX_STACK);
  }
  const details = fields.details ? safeDetails(fields.details) : undefined;
  if (details && Object.keys(details).length) optional.details = details;
  for (const [k, v] of Object.entries(optional)) {
    if (v !== undefined && v !== null && v !== "") (record as Record<string, unknown>)[k] = v;
  }
  return record;
}

export function redact(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${HIDDEN}@`)
    .replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, HIDDEN)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${HIDDEN}`)
    .replace(/\binko_[A-Za-z0-9_-]{16,}/g, `inko_${HIDDEN}`)
    .replace(/(?<![\w-])((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\r\n"']+)/gi, `$1$2${HIDDEN}`)
    .replace(/(?<![\w-])([\w-]*(?:token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|session)[\w-]*)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"'&,;]+)/gi, `$1$2${HIDDEN}`)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, "[почта]")
    .replace(/[A-Za-z0-9_-]{40,}/g, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? HIDDEN : run));
}
