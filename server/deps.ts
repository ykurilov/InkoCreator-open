import type { Hono } from "hono";
import type { SessionUser } from "@shared/api/common";
import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import type { EventBus } from "./events/bus.ts";
import type { Lifecycle } from "./http/lifecycle.ts";
import type { KeySetRegistry } from "./key-sets/registry.ts";
import type { Providers } from "./providers/index.ts";

export type Clock = { now(): Date };
export const systemClock: Clock = { now: () => new Date() };

/** Всё, что модули получают при сборке приложения. Новые общие зависимости добавляются сюда. */
export type AppDeps = {
  config: Config;
  db: Db;
  bus: EventBus;
  clock: Clock;
  /** Уходит ли копия (SIGTERM при выкладке). Нет — копия всегда «готова» (тесты). */
  lifecycle?: Lifecycle;
  /** Адаптеры поставщиков для любого набора ключей — только тесты. Нет — по набору генерации (keySets). */
  providers?: Providers;
  /** Наборы ключей поставщиков (server/key-sets/registry.ts). Нет — общий реестр на настройки и базу. */
  keySets?: KeySetRegistry;
  /** Куда отдать работу, которую не ждут (уборка задачи у поставщика). Нет — идёт сама по себе; тесты её дожидаются. */
  background?: (work: Promise<void>) => void;
  /** Сборка страницы, которую раздаёт копия (главный скрипт из dist/index.html). Нет — копия страницу не раздаёт. */
  clientBuild?: string | null;
};

/** `c.var.user` кладут requireUser / requireAdmin из server/access. */
/** `session` — сессия запроса: отпечаток и срок доступа человека (потоку событий — закрыться вовремя). */
export type AppEnv = { Variables: { user: SessionUser; session: { id: string; accessUntil: Date | null } } };
export type App = Hono<AppEnv>;

/** Вход каждого модуля сервера: подключить свои маршруты. */
export type ModuleRoutes = (app: App, deps: AppDeps) => void;
