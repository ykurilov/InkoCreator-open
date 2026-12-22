// Потоковая HTML-страница студии со встроенным стартовым ответом bootstrap.
import { constants, createGzip } from "node:zlib";
import { INLINE_BOOTSTRAP_ID, PARKED_START_KEY } from "@shared/inline-bootstrap";
import type { Context } from "hono";
import * as access from "../access/index.ts";
import type { Session } from "../access/index.ts";
import type { App, AppDeps, AppEnv } from "../deps.ts";
import { logError, noteRequestUser } from "../error-log/index.ts";
import { startBootstrap, type BootstrapBody } from "./bootstrap.ts";
import { parkStart } from "./parked-starts.ts";

export type StudioPageHooks = { beforeStart?: (c: Context) => Promise<void>; dataDeadlineMs?: number };
export const PAGE_DATA_DEADLINE_MS = 2_000;

const STUDIO_ROUTE = /^\/(?:r\/[^/]+|settings(?:\/[a-z-]+){0,2}|admin)?\/?$/;
const BOOTSTRAP_PRELOAD = /\s*<link rel="preload" href="\/api\/bootstrap"[^>]*>/;
const MODULE_SCRIPT = /<script type="module"(?=[^>]*\bsrc=)/g;
const LATE = Symbol("late");

export const isStudioRoute = (path: string) => STUDIO_ROUTE.test(path);
export const inlineJson = (value: unknown) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
const tag = (value: unknown) => `<script type="application/json" id="${INLINE_BOOTSTRAP_ID}">${inlineJson(value)}</script>`;

function acceptsGzip(header: string | undefined): boolean {
  return (header ?? "").split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (name !== "gzip") return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

function pageStream(gzip: boolean, produce: (write: (text: string) => void) => Promise<void>): ReadableStream<Uint8Array> {
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const push = (bytes: Uint8Array) => { if (!closed) try { controller.enqueue(bytes); } catch { closed = true; } };
      const finish = () => { if (!closed) { closed = true; controller.close(); } };
      const encoder = new TextEncoder();
      let sink: { write(text: string): void; end(): void };
      if (gzip) {
        const zip = createGzip();
        zip.on("data", (chunk: Buffer) => push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
        zip.on("end", finish);
        zip.on("error", (error) => { logError("studio_page.gzip_failed", error); finish(); });
        sink = { write: (text) => { zip.write(text); zip.flush(constants.Z_SYNC_FLUSH); }, end: () => zip.end() };
      } else {
        sink = { write: (text) => push(encoder.encode(text)), end: finish };
      }
      void produce(sink.write).catch((error: unknown) => logError("studio_page.stream_failed", error)).finally(sink.end);
    },
    cancel() { closed = true; },
  });
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<typeof LATE>((r) => { timer = setTimeout(() => r(LATE), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function mountStudioPage(app: App, deps: AppDeps, html: string, hooks: StudioPageHooks = {}) {
  const cut = html.lastIndexOf("</body>");
  if (cut < 0 || !BOOTSTRAP_PRELOAD.test(html)) {
    logError("studio_page.unexpected_html", new Error("В index.html нет </body> или предзагрузки /api/bootstrap"));
    return;
  }
  const head = html.slice(0, cut).replace(BOOTSTRAP_PRELOAD, "").replace(MODULE_SCRIPT, '<script type="module" async');
  const tail = html.slice(cut);
  const deadlineMs = hooks.dataDeadlineMs ?? PAGE_DATA_DEADLINE_MS;

  async function startData(c: Context<AppEnv>, identity: Session): Promise<BootstrapBody | null> {
    try {
      await hooks.beforeStart?.(c);
      const user = await access.pageUser(deps, identity);
      if (!user) return null;
      noteRequestUser(user.id);
      return await (await startBootstrap(deps, user))();
    } catch (error) {
      logError("studio_page.data_failed", error);
      return null;
    }
  }

  app.get("*", async (c, next) => {
    if (!isStudioRoute(c.req.path)) return next();
    let identity: Session | null;
    try { identity = await access.pageIdentity(deps, c); } catch (error) { logError("studio_page.identity_failed", error); return next(); }
    if (!identity) return next();
    const found = identity, gzip = acceptsGzip(c.req.header("accept-encoding"));
    c.header("Content-Type", "text/html; charset=UTF-8");
    c.header("Cache-Control", "private, no-store");
    c.header("X-Accel-Buffering", "no");
    c.header("Vary", "Accept-Encoding");
    if (gzip) c.header("Content-Encoding", "gzip");
    return c.body(pageStream(gzip, async (write) => {
      write(head);
      try {
        const work = startData(c, found);
        const data = await withDeadline(work, deadlineMs);
        if (data === LATE) {
          logError("studio_page.data_late", new Error(`Стартовый ответ не успел за ${deadlineMs} мс`));
          write(tag({ [PARKED_START_KEY]: parkStart(work) }));
        } else if (data) write(tag(data));
      } catch (error) {
        logError("studio_page.data_failed", error);
      }
      write(tail);
    }), 200);
  });
}
