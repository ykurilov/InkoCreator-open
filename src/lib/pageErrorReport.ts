import { awaitsStaleReload } from "./staleBuildReload";

const MAX_REPORTS = 5;
const MAX_RENDER_REPORTS = 3;
const IGNORED = [/^Script error\.?$/, /ResizeObserver loop/];

type ReportKind = "error" | "rejection" | "render";

const sent = new Set<string>();
const sentRender = new Set<string>();
const sentErrors = new WeakSet<object>();

function send(kind: ReportKind, error: unknown, extra: { source?: string; line?: number; column?: number; componentStack?: string } = {}) {
  if (awaitsStaleReload(error) || (typeof error === "object" && error && sentErrors.has(error))) return;
  const message = error instanceof Error ? error.message : String(error);
  const render = kind === "render";
  const keys = render ? sentRender : sent;
  if (keys.size >= (render ? MAX_RENDER_REPORTS : MAX_REPORTS) || IGNORED.some((p) => p.test(message))) return;
  const key = render ? `${message}\n${extra.componentStack?.trim().slice(0, 200) ?? ""}` : `${kind}:${message}`;
  if (keys.has(key)) return;
  keys.add(key);
  if (typeof error === "object" && error) sentErrors.add(error);
  const stack = [error instanceof Error ? error.stack : undefined, extra.componentStack && `Компоненты:${extra.componentStack}`].filter(Boolean).join("\n\n");
  const body = JSON.stringify({
    kind: render ? "error" : kind,
    name: error instanceof Error ? error.name.slice(0, 100) : undefined,
    message: message.slice(0, 1000),
    stack: stack ? (stack.length > 4000 ? `${stack.slice(0, 2500)}\n…\n${stack.slice(-1490)}` : stack) : undefined,
    source: render ? "react-render" : extra.source?.slice(0, 500),
    line: extra.line,
    column: extra.column,
    page: location.pathname.slice(0, 300),
  });
  void fetch("/api/client-errors", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
}

export const reportRenderCrash = (error: unknown, componentStack?: string | null) =>
  send("render", error, { componentStack: componentStack ?? undefined });

export function reportPageErrors(): void {
  window.addEventListener("error", (event) => {
    if (event.filename && !event.filename.startsWith(location.origin)) return;
    send("error", event.error ?? event.message, { source: event.filename, line: event.lineno, column: event.colno });
  });
  window.addEventListener("unhandledrejection", (event) => send("rejection", event.reason));
}
