import { streamSSE } from "hono/streaming";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { createEventHub, PING_INTERVAL_MS, STREAM_MAX_MS, type Connection, type EventHub, type StreamEntry } from "./stream.ts";

/** Все потоки процесса: closeAll() закрывает их при остановке сервера. */
export const hubs = new Set<EventHub>();

/** GET /api/events — один поток SSE на вкладку, только события своего пользователя. */
export const routes: ModuleRoutes = (app, deps) => {
  const hub = createEventHub(deps.bus);
  hubs.add(hub);

  app.get("/api/events", access.requireUser(deps), (c) => {
    const userId = c.var.user.id;
    const session = c.var.session;
    const lastEventId = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    c.header("X-Accel-Buffering", "no");

    return streamSSE(c, async (stream) => {
      // Записи идут строго по очереди: порядок событий для клиента важен.
      let queue = Promise.resolve();
      const enqueue = (write: () => Promise<unknown>) => {
        queue = queue.then(write).then(
          () => undefined,
          () => undefined,
        );
      };
      const sendEntry = (entry: StreamEntry) =>
        enqueue(() => stream.writeSSE({ id: String(entry.id), event: entry.event.type, data: JSON.stringify(entry.event.data) }));

      let closeFromServer = () => {};
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(resolve);
        closeFromServer = resolve;
      });
      const connection: Connection = { sessionId: session.id, send: sendEntry, close: () => closeFromServer() };

      enqueue(() => stream.write(": connected\nretry: 2000\n\n"));
      // Своя сборка страницы — вкладка со старым кодом поймёт, что вышла новая версия. Без номера: досылку не сбивает.
      const build = deps.clientBuild;
      if (build) enqueue(() => stream.writeSSE({ event: "build", data: JSON.stringify({ entry: build }) }));
      const backlog = hub.attach(userId, lastEventId, connection);
      if (Array.isArray(backlog)) backlog.forEach(sendEntry);
      else enqueue(() => stream.writeSSE({ id: String(backlog.resyncId), event: "resync", data: "{}" }));

      const ping = setInterval(() => enqueue(() => stream.write(": ping\n\n")), PING_INTERVAL_MS);
      // Поток закрывается к концу срока доступа: переподключение уже упрётся в «Доступ закончился».
      const accessLeftMs = session.accessUntil ? session.accessUntil.getTime() - deps.clock.now().getTime() : Infinity;
      const expire = setTimeout(closeFromServer, Math.max(0, Math.min(STREAM_MAX_MS, accessLeftMs)));
      await closed;
      clearInterval(ping);
      clearTimeout(expire);
      hub.detach(userId, connection);
      await queue;
    });
  });
};
