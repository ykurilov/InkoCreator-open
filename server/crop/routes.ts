// POST /api/crops — «Кадрировать» в просмотре.
import { cropRequestSchema } from "@shared/api/crop";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { requestHashOf } from "../generation/launch.ts";
import { runIdempotentEdit } from "../image-edit/routes.ts";
import { cropToWork } from "./works.ts";

const HUMAN_ERRORS = {
  bad_input: [422, "Проверьте рамку"],
  not_found: [404, "Картинка не найдена"],
  not_image: [422, "Эту картинку нельзя кадрировать"],
  face_not_found: [422, "Лицо не найдено"],
  too_small: [422, "Рамка слишком маленькая"],
  whole_image: [422, "Рамка охватывает всю картинку: сдвиньте края"],
} as const;

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/crops", access.requireUser(deps), async (c) => {
    const userId = c.var.user.id;
    const { clientId, ...asked } = cropRequestSchema.parse(await c.req.json().catch(() => ({})));
    const requestHash = requestHashOf(asked);
    return runIdempotentEdit(c, deps, userId, clientId, requestHash, HUMAN_ERRORS, () =>
      cropToWork(deps, userId, { resultId: asked.sourceResultId }, { frame: asked.frame }, { clientId, requestHash }),
    );
  });
};
