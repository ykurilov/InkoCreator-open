// Сигналы между копиями сервера через PostgreSQL LISTEN/NOTIFY и отметка живой копии (advisory lock).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { logError, logWarning } from "../error-log/index.ts";
import type { Db } from "./client.ts";

export const NOTIFY_PAYLOAD_LIMIT = 7900;
export const COPY_LOCK_SPACE = 0x796b63;
const RECONNECT_MAX_MS = 5000;
const CHANNEL_NAME = /^[a-z_][a-z0-9_]*$/;
const LEGACY_UUID_LEN = 36;
const UUID_36 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Notifier = {
  readonly instanceId: string;
  notify(channel: string, payload: string): void;
  listen(channel: string, handler: (payload: string) => void): () => void;
  onReconnect(handler: () => void): () => void;
  ready(): Promise<void>;
  close(): Promise<void>;
};

const quoted = (channel: string) => {
  if (!CHANNEL_NAME.test(channel)) throw new Error(`недопустимое имя канала: ${channel}`);
  return `"${channel}"`;
};

export function createNotifier(connectionString: string, options: { instanceId?: string } = {}): Notifier {
  const instanceId = options.instanceId ?? randomUUID();
  const legacyFormat = UUID_36.test(instanceId);
  const handlers = new Map<string, Set<(payload: string) => void>>(), reconnectHandlers = new Set<() => void>();
  let connectedBefore = false, closed = false;
  let active: pg.Client | null = null, connecting: Promise<pg.Client> | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  function deliver(message: pg.Notification): void {
    const raw = message.payload ?? "";
    let senderId: string;
    let payload: string;
    if (raw.length >= LEGACY_UUID_LEN && UUID_36.test(raw.slice(0, LEGACY_UUID_LEN))) {
      senderId = raw.slice(0, LEGACY_UUID_LEN);
      payload = raw[LEGACY_UUID_LEN] === "|" ? raw.slice(LEGACY_UUID_LEN + 1) : raw.slice(LEGACY_UUID_LEN);
    } else {
      const sep = raw.indexOf("|");
      [senderId, payload] = sep >= 0
        ? [raw.slice(0, sep), raw.slice(sep + 1)]
        : [raw.slice(0, LEGACY_UUID_LEN), raw.slice(LEGACY_UUID_LEN)];
    }
    if (senderId === instanceId) return;
    for (const h of [...(handlers.get(message.channel) ?? [])]) {
      try { h(payload); } catch (error) { logError("notify.handler_failed", error, { module: "db/notify", details: { channel: message.channel } }); }
    }
  }

  function lost(client: pg.Client, error: unknown): void {
    if (active !== client) return;
    logWarning("notify.connection_lost", error, { module: "db/notify" });
    active = null;
    connecting = null;
    void client.end().catch(() => {});
    if (!closed) void connection().catch(() => {});
  }

  async function takeCopyLock(client: pg.Client): Promise<void> {
    const taken = await client.query<{ taken: boolean }>("select pg_try_advisory_lock($1, hashtext($2)) as taken", [COPY_LOCK_SPACE, instanceId]);
    if (taken.rows[0]?.taken) return;
    await client.query(
      "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and classid = $1 and objid = hashtext($2)::oid and objsubid = 2 and granted and pid <> pg_backend_pid()",
      [COPY_LOCK_SPACE, instanceId],
    ).catch(() => {});
    throw new Error("notify: отметку копии держит прежнее соединение");
  }

  async function open(): Promise<pg.Client> {
    for (let attempt = 0; ; attempt++) {
      if (closed) throw new Error("notify: закрыт");
      const client = new pg.Client({ connectionString });
      client.on("notification", deliver);
      client.on("error", (error) => lost(client, error));
      client.on("end", () => lost(client, new Error("соединение закрыто")));
      try {
        await client.connect();
        await takeCopyLock(client);
        for (const ch of handlers.keys()) await client.query(`LISTEN ${quoted(ch)}`);
        active = client;
        if (connectedBefore) {
          for (const h of [...reconnectHandlers]) {
            try { h(); } catch (error) { logError("notify.handler_failed", error, { module: "db/notify", details: { reconnect: true } }); }
          }
        }
        connectedBefore = true;
        return client;
      } catch (error) {
        client.removeAllListeners();
        await client.end().catch(() => {});
        logError("notify.connect_failed", error, { module: "db/notify", details: { attempt } });
        await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** attempt, RECONNECT_MAX_MS)));
      }
    }
  }

  const connection = () => (connecting ??= open());
  function run(query: string, params: unknown[] = []): Promise<unknown> {
    const next = chain.then(async () => (await connection()).query(query, params));
    chain = next.catch(() => {});
    return next;
  }

  return {
    instanceId,
    notify(channel, payload) {
      if (Buffer.byteLength(payload) > NOTIFY_PAYLOAD_LIMIT) throw new Error(`notify ${channel}: сообщение больше ${NOTIFY_PAYLOAD_LIMIT} байт`);
      const wire = legacyFormat ? `${instanceId}${payload}` : `${instanceId}|${payload}`;
      if (!closed) run("select pg_notify($1, $2)", [channel, wire]).catch((error) => logError("notify.send_failed", error, { module: "db/notify", details: { channel } }));
    },
    listen(channel, handler) {
      quoted(channel);
      let set = handlers.get(channel);
      if (!set) {
        handlers.set(channel, (set = new Set()));
        run(`LISTEN ${quoted(channel)}`).catch((error) => logError("notify.listen_failed", error, { module: "db/notify", details: { channel } }));
      }
      set.add(handler);
      return () => {
        set.delete(handler);
        if (set.size > 0 || handlers.get(channel) !== set) return;
        handlers.delete(channel);
        if (!closed) run(`UNLISTEN ${quoted(channel)}`).catch(() => {});
      };
    },
    onReconnect(handler) { reconnectHandlers.add(handler); return () => void reconnectHandlers.delete(handler); },
    async ready() { await run("select 1"); },
    async close() {
      if (closed) return;
      closed = true;
      await chain;
      const client = active;
      active = null;
      connecting = null;
      if (client) { client.removeAllListeners(); await client.end().catch(() => {}); }
    },
  };
}

export async function aliveCopies(db: Db, instanceIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(instanceIds)];
  if (!ids.length) return new Set();
  const result = await db.execute<{ id: string }>(sql`
    select id from unnest(${sql.param(ids)}::text[]) as id
    where exists (
      select 1 from pg_locks
      where locktype = 'advisory' and granted and objsubid = 2
        and classid = ${COPY_LOCK_SPACE}::oid and objid = hashtext(id)::oid
        and database = (select oid from pg_database where datname = current_database())
    )`);
  return new Set(result.rows.map((r) => r.id));
}
