// Поток SSE: буфер досылки на пользователя, resync и закрытие при signed-out.
import type { EventBus } from "./bus.ts";
import type { AppEvent } from "./types.ts";

export const EVENT_BUFFER_SIZE = 200;
export const EVENT_LOGS_LIMIT = 5_000;
export const PING_INTERVAL_MS = 20_000;
export const STREAM_MAX_MS = 10 * 60_000;

export type StreamEntry = { id: number; event: AppEvent };
export type Connection = { sessionId?: string; send(entry: StreamEntry): void; close(): void };
type UserLog = { lastId: number; buffer: StreamEntry[] };

const hubOfBus = new WeakMap<EventBus, EventHub>();
export const currentEventId = (bus: EventBus, userId: string) => hubOfBus.get(bus)?.lastIdOf(userId);

export function createEventHub(bus: EventBus, startedAtMs = Date.now(), maxLogs = EVENT_LOGS_LIMIT) {
  let baseId = startedAtMs * 1000;
  const logs = new Map<string, UserLog>(), connections = new Map<string, Set<Connection>>();

  const evictInactiveLogs = () => {
    if (logs.size <= maxLogs) return;
    for (const [uid, entry] of logs) {
      if (logs.size <= maxLogs) break;
      if ((connections.get(uid)?.size ?? 0) > 0) continue;
      logs.delete(uid);
      baseId = Math.max(baseId + 1, entry.lastId + 1);
    }
  };

  const logOf = (userId: string) => {
    let log = logs.get(userId);
    if (log) {
      logs.delete(userId);
      logs.set(userId, log);
      return log;
    }
    log = { lastId: baseId, buffer: [] };
    logs.set(userId, log);
    evictInactiveLogs();
    return log;
  };

  const deliver = (userId: string, event: AppEvent) => {
    if (event.type === "signed-out") {
      const { onlySession, exceptSession } = event.data;
      for (const conn of [...(connections.get(userId) ?? [])]) {
        if ((onlySession !== undefined && conn.sessionId !== onlySession) || (exceptSession !== undefined && conn.sessionId === exceptSession)) continue;
        conn.close();
      }
      return;
    }
    const log = logOf(userId), entry = { id: ++log.lastId, event };
    log.buffer.push(entry);
    if (log.buffer.length > EVENT_BUFFER_SIZE) log.buffer.shift();
    for (const conn of connections.get(userId) ?? []) conn.send(entry);
  };

  const unsubscribe = bus.subscribeAll(deliver);
  const stopReconnect = bus.onReconnect(() => { for (const userId of [...logs.keys()]) deliver(userId, { type: "resync", data: {} }); });

  const hub = {
    lastIdOf: (userId: string) => String(logOf(userId).lastId),
    attach(userId: string, lastEventId: string | undefined, connection: Connection) {
      const log = logOf(userId);
      let backlog: StreamEntry[] | { resyncId: number } = [];
      if (lastEventId !== undefined && lastEventId !== "") {
        const last = Number(lastEventId), oldest = log.buffer[0]?.id ?? log.lastId + 1;
        backlog = !Number.isSafeInteger(last) || last < oldest - 1 || last > log.lastId ? { resyncId: log.lastId } : log.buffer.filter((e) => e.id > last);
      }
      let set = connections.get(userId);
      if (!set) connections.set(userId, (set = new Set()));
      set.add(connection);
      return backlog;
    },
    detach(userId: string, connection: Connection) {
      const set = connections.get(userId);
      set?.delete(connection);
      if (set?.size === 0) {
        connections.delete(userId);
        evictInactiveLogs();
      }
    },
    closeAll() {
      for (const set of connections.values()) for (const conn of [...set]) conn.close();
      connections.clear();
      unsubscribe();
      stopReconnect();
    },
  };
  hubOfBus.set(bus, hub);
  return hub;
}

export type EventHub = ReturnType<typeof createEventHub>;
