import * as access from "../access/index.ts";
import * as admin from "../admin/index.ts";
import * as credits from "../credits/index.ts";
import * as characterSheets from "../character-sheets/index.ts";
import * as clientMcp from "../client-mcp/index.ts";
import * as crop from "../crop/index.ts";
import * as imageEdit from "../image-edit/index.ts";
import * as masks from "../masks/index.ts";
import * as svgLayers from "../svg-layers/index.ts";
import type { App, AppDeps } from "../deps.ts";
import * as errorLog from "../error-log/index.ts";
import * as events from "../events/index.ts";
import * as feed from "../feed/index.ts";
import * as files from "../files/index.ts";
import * as generation from "../generation/index.ts";
import * as modelSets from "../model-sets/index.ts";
import * as shares from "../shares/index.ts";
import * as references from "../references/index.ts";
import * as bootstrap from "./bootstrap.ts";
import * as health from "./health.ts";

/**
 * Одна строка на модуль. Каждый модуль сам объявляет свои маршруты в своём routes(),
 * поэтому срезы не правят этот файл.
 */
export function mountRoutes(app: App, deps: AppDeps): void {
  health.routes(app, deps);
  bootstrap.routes(app, deps);
  access.routes(app, deps); // S1: /api/auth/*, тестовый вход
  credits.routes(app, deps); // S2
  admin.routes(app, deps); // S2: /api/admin/*
  generation.routes(app, deps); // S4: /api/generations
  files.routes(app, deps); // S4: /files/*
  events.routes(app, deps); // S4: /api/events
  feed.routes(app, deps); // S4, S6, S7: /api/feed, /api/results/*
  references.routes(app, deps); // S5: /api/references
  characterSheets.routes(app, deps); // /api/character-sheets — «Создать карту персонажа»
  crop.routes(app, deps); // 016: /api/crops — кадрирование
  imageEdit.routes(app, deps); // 017: /api/image-edits — «Редактор»: кадр и цвет
  masks.routes(app, deps); // 018: /api/image-masks — выделения нейросетью: небо и главный объект
  svgLayers.routes(app, deps); // /api/svg-layers — «Слои»: правка SVG по слоям
  modelSets.routes(app, deps); // 013: /api/model-sets/*, /api/admin/models* — «Мои модели»
  shares.routes(app, deps); // 024: /w/:token*, /api/results/:id/share, /api/admin/shares* — «Поделиться»
  clientMcp.routes(app, deps); // /mcp и /api/mcp-token — клиентский MCP
  errorLog.routes(app, deps); // /api/client-errors — ошибки страницы в журнал
}
