import { hubs } from "./routes.ts";

// Модуль events: шина (bus.ts) и поток SSE GET /api/events.
export { createMemoryEventBus, createPostgresEventBus, type EventBus } from "./bus.ts";
export type { AppEvent } from "./types.ts";
export { routes } from "./routes.ts";

/** Закрыть все открытые потоки SSE при остановке сервера. */
export async function closeAll(): Promise<void> {
  for (const hub of hubs) hub.closeAll();
  hubs.clear();
}
