// Шина событий пользователя: в памяти процесса или поверх PostgreSQL LISTEN/NOTIFY.
import { NOTIFY_PAYLOAD_LIMIT, type Notifier } from "../db/notify.ts";
import { logError } from "../error-log/index.ts";
import type { AppEvent } from "./types.ts";

export interface EventBus {
  publish(userId: string, event: AppEvent): void;
  subscribe(userId: string, handler: (event: AppEvent) => void): () => void;
  subscribeAll(handler: (userId: string, event: AppEvent) => void): () => void;
  onReconnect(handler: () => void): () => void;
}

export function createMemoryEventBus(): EventBus {
  const handlers = new Map<string, Set<(event: AppEvent) => void>>();
  const everyone = new Set<(userId: string, event: AppEvent) => void>();
  const run = (fn: () => void) => { try { fn(); } catch (error) { logError("events.handler_failed", error, { module: "events" }); } };
  return {
    publish(userId, event) {
      for (const h of [...everyone]) run(() => h(userId, event));
      for (const h of [...(handlers.get(userId) ?? [])]) run(() => h(event));
    },
    subscribe(userId, handler) {
      let set = handlers.get(userId);
      if (!set) handlers.set(userId, (set = new Set()));
      set.add(handler);
      return () => { set.delete(handler); if (set.size === 0) handlers.delete(userId); };
    },
    subscribeAll(handler) { everyone.add(handler); return () => void everyone.delete(handler); },
    onReconnect: () => () => {},
  };
}

export const APP_EVENTS_CHANNEL = "inko_app_events";
type WireMessage = { userId: string; event: AppEvent } | { userId: string; resync: true };

export function createPostgresEventBus(notifier: Notifier): EventBus {
  const local = createMemoryEventBus();
  notifier.listen(APP_EVENTS_CHANNEL, (payload) => {
    let message: WireMessage;
    try { message = JSON.parse(payload) as WireMessage; } catch (error) { logError("events.bad_message", error, { module: "events" }); return; }
    local.publish(message.userId, "resync" in message ? { type: "resync", data: {} } : message.event);
  });
  return {
    publish(userId, event) {
      local.publish(userId, event);
      const full = JSON.stringify({ userId, event } satisfies WireMessage);
      notifier.notify(APP_EVENTS_CHANNEL, Buffer.byteLength(full) <= NOTIFY_PAYLOAD_LIMIT ? full : JSON.stringify({ userId, resync: true } satisfies WireMessage));
    },
    subscribe: local.subscribe,
    subscribeAll: local.subscribeAll,
    onReconnect: (handler) => notifier.onReconnect(handler),
  };
}
