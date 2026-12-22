import { imageMaskRequestSchema, type ImageMaskResponse } from "@shared/api/image-masks";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { HttpError } from "../http/errors.ts";
import { areaMaskFor } from "./area-masks.ts";

// POST /api/image-masks — выделить небо на своей картинке (локальная модель ONNX).
// 200 — маска из хранилища или только что посчитанная; 404 — нет такой своей картинки; 422 — не обычная картинка;
// 429 — слишком частые запросы; 502 — не удалось посчитать маску.

const STATUS = { not_found: 404, not_image: 422, rate_limited: 429, mask_failed: 502 } as const;

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/image-masks", access.requireUser(deps), async (c) => {
    const body = imageMaskRequestSchema.parse(await c.req.json().catch(() => ({})));
    const source = body.sourceResultId ? { resultId: body.sourceResultId } : { referenceId: body.referenceId! };
    const outcome = await areaMaskFor(deps, c.var.user.id, source, body.area);
    if (outcome.status === "error") {
      if (outcome.code === "rate_limited") c.header("Retry-After", String(outcome.retryAfterSeconds));
      throw new HttpError(STATUS[outcome.code], outcome.code, outcome.code === "not_found" ? "Картинка не найдена" : outcome.message);
    }
    return c.json({ mask: outcome.mask } satisfies ImageMaskResponse, 200);
  });
};
