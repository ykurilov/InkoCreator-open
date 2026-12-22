// POST /api/svg-layers — «Сохранить» в «Слоях».
import { createHash } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { svgLayersQuerySchema } from "@shared/api/svg-layers";
import { SVG_LAYERS_MAX_BYTES } from "@shared/svg-layers";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { requestHashOf } from "../generation/launch.ts";
import { errorResponse, HttpError } from "../http/errors.ts";
import { rateLimited, type RateLimit } from "../http/rate-limit.ts";
import { runIdempotentEdit } from "../image-edit/routes.ts";
import { saveLayersWork } from "./works.ts";

const HUMAN_ERRORS = {
  not_found: [404, "Картинка не найдена"],
  not_svg: [422, "Слои есть только у SVG"],
  bad_svg: [422, "Файл не читается как SVG"],
  no_layers: [422, "В файле не осталось ничего видимого: сохранять нечего"],
  foreign_image: [422, "В файле картинка, которой не было в исходном"],
} as const;

export const SVG_LAYERS_SAVE_LIMITS = {
  perMinute: { limit: 20, windowMs: 60_000 },
  perHour: { limit: 200, windowMs: 60 * 60_000 },
} satisfies Record<string, RateLimit>;

export const routes: ModuleRoutes = (app, deps) => {
  app.post(
    "/api/svg-layers",
    access.requireUser(deps),
    bodyLimit({ maxSize: SVG_LAYERS_MAX_BYTES, onError: (c) => errorResponse(c, new HttpError(413, "too_large", "Файл слишком большой")) }),
    async (c) => {
      const userId = c.var.user.id;
      for (const [window, rule] of Object.entries(SVG_LAYERS_SAVE_LIMITS)) {
        const limited = rateLimited(deps, c, `svg-layers:${window}:${userId}`, rule);
        if (limited) return limited;
      }
      const { clientId, sourceResultId } = svgLayersQuerySchema.parse(c.req.query());
      const svg = await c.req.text();
      const requestHash = requestHashOf({ sourceResultId, svg: createHash("sha256").update(svg).digest("hex") });
      return runIdempotentEdit(c, deps, userId, clientId, requestHash, HUMAN_ERRORS, () =>
        saveLayersWork(deps, userId, sourceResultId, svg, { clientId, requestHash }),
      );
    },
  );
};
