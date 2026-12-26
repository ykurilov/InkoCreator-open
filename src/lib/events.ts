import type { QueryClient } from "@tanstack/react-query";
import type { ExpiringCreditsDto } from "@shared/api/credits";
import type { FeedItem } from "@shared/api/feed";
import { isFeedItem } from "@shared/api/payloads";
import { applyResult, hasPending, refetchFeed, removeResult, returnResult } from "@/features/feed/cache";
import { noteLaunchItem } from "@/features/feed/sending-store";
import { loadUser, loginUrl } from "./auth-client";
import { fetchBootstrapUntil, queryKeys, type Bootstrap } from "./bootstrap";
import { noticeServerBuild } from "./staleBuildReload";
import { creditHistoryKey } from "./wallet";

const RECONNECT_MS = 3000;
const STALE_MS = 6 * 60 * 60 * 1000;

function parse(event: MessageEvent): unknown {
  try { return JSON.parse(event.data as string); } catch { return null; }
}

export function connectEvents(client: QueryClient): () => void {
  let source: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let lastId = client.getQueryData<Bootstrap>(queryKeys.bootstrap)?.eventId;
  let syncedAt = Date.now();
  let catalogController: AbortController | null = null;
  let catalogSeq = 0;

  const refreshCatalog = async () => {
    catalogController?.abort();
    const controller = new AbortController();
    catalogController = controller;
    const seq = ++catalogSeq;
    try {
      const fresh = await fetchBootstrapUntil(controller.signal);
      if (closed || seq !== catalogSeq) return;
      client.setQueryData(queryKeys.catalog, fresh.catalog);
      client.setQueryData<Bootstrap>(queryKeys.bootstrap, (cur) => (cur ? { ...cur, catalog: fresh.catalog, generationBlocked: fresh.generationBlocked } : fresh));
    } catch { /* retry on next event */ } finally {
      if (catalogController === controller) catalogController = null;
    }
  };

  const resync = () => {
    syncedAt = Date.now();
    void refetchFeed(client);
    void refreshCatalog();
    for (const queryKey of [["result"], ["generation"], ["result-neighbors"], queryKeys.balance, queryKeys.expiring, creditHistoryKey]) {
      void client.invalidateQueries({ queryKey });
    }
  };

  const afterClosed = async () => {
    const user = await loadUser().catch(() => undefined);
    if (closed) return;
    if (user === null) { closed = true; location.assign(loginUrl()); return; }
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(open, RECONNECT_MS);
  };

  const open = () => {
    if (closed) return;
    source?.close();
    const current = new EventSource(lastId ? `/api/events?lastEventId=${encodeURIComponent(lastId)}` : "/api/events", { withCredentials: true });
    source = current;
    const listen = (type: string, handler: (event: MessageEvent) => void) =>
      current.addEventListener(type, (e) => {
        const msg = e as MessageEvent;
        if (msg.lastEventId) lastId = msg.lastEventId;
        handler(msg);
      });

    current.addEventListener("open", () => { if (!lastId) resync(); });
    current.addEventListener("build", (e) => {
      const entry = (parse(e as MessageEvent) as { entry?: unknown } | null)?.entry;
      if (typeof entry === "string") noticeServerBuild(entry);
    });
    listen("result", (e) => {
      const data = parse(e);
      if (!isFeedItem(data)) return;
      const { clientId, ...item } = data as FeedItem & { clientId?: unknown };
      if (typeof clientId === "string") noteLaunchItem(clientId, item);
      applyResult(client, item);
      if (item.kind === "image" && item.upscale) void client.invalidateQueries({ queryKey: ["generation"] });
    });
    listen("result-restored", (e) => { const item = parse(e); if (isFeedItem(item)) returnResult(client, item); });
    listen("result-deleted", (e) => { const id = (parse(e) as { id?: unknown } | null)?.id; if (typeof id === "string") removeResult(client, id); });
    listen("balance", (e) => {
      const data = parse(e) as { balance?: unknown; expiring?: ExpiringCreditsDto } | null;
      if (typeof data?.balance === "number") client.setQueryData(queryKeys.balance, data.balance);
      if (data?.expiring) client.setQueryData(queryKeys.expiring, data.expiring);
      void client.cancelQueries({ queryKey: queryKeys.balance });
      void client.cancelQueries({ queryKey: queryKeys.expiring });
      void client.invalidateQueries({ queryKey: creditHistoryKey });
    });
    listen("generation", (e) => {
      const id = (parse(e) as { id?: string } | null)?.id;
      if (!id) return;
      const details = { queryKey: ["generation", id] };
      void client.cancelQueries(details).then(() => client.invalidateQueries(details));
    });
    listen("catalog", () => void refreshCatalog());
    listen("resync", resync);
    current.addEventListener("error", () => {
      if (current.readyState === EventSource.CLOSED && source === current) void afterClosed();
    });
  };

  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    const stale = Date.now() - syncedAt > STALE_MS;
    if (!source || source.readyState === EventSource.CLOSED) {
      clearTimeout(reconnectTimer);
      open();
      if (stale) resync();
      return;
    }
    if (stale || hasPending(client)) resync();
  };

  open();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    closed = true;
    clearTimeout(reconnectTimer);
    catalogController?.abort();
    catalogController = null;
    document.removeEventListener("visibilitychange", onVisible);
    source?.close();
  };
}
