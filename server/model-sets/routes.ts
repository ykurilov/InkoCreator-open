import type { Context } from "hono";
import { modelSetOpSchema, noveltyBodySchema, starterBodySchema } from "@shared/api/model-sets";
import type { ModelKind } from "@shared/model-sets";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { invalid, notFound } from "../http/errors.ts";
import { adminState, applyUserOp, isModelKind, setNovelty, setStarter } from "./store.ts";

// Адреса «Моих моделей».

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw invalid([{ path: "", message: "Ожидается JSON" }]);
  }
}

function kindParam(c: Context): ModelKind {
  const kind = c.req.param("kind") ?? "";
  if (!isModelKind(kind)) throw notFound();
  return kind;
}

export const routes: ModuleRoutes = (app, deps) => {
  app.patch("/api/model-sets/:kind", access.requireUser(deps), async (c) => {
    const kind = kindParam(c);
    const op = modelSetOpSchema.parse(await readJson(c));
    return c.json(await applyUserOp(deps, c.var.user.id, kind, op));
  });

  app.get("/api/admin/models", access.requireAdmin(deps), async (c) => c.json(await adminState(deps)));

  app.put("/api/admin/models/:kind/starter", access.requireAdmin(deps), async (c) => {
    const kind = kindParam(c);
    const { models, revision } = starterBodySchema.parse(await readJson(c));
    return c.json(await setStarter(deps, c.var.user.id, kind, models, revision));
  });

  app.put("/api/admin/models/:kind/novelty", access.requireAdmin(deps), async (c) => {
    const kind = kindParam(c);
    const { modelId, on, revision } = noveltyBodySchema.parse(await readJson(c));
    return c.json(await setNovelty(deps, c.var.user.id, kind, modelId, on, revision));
  });
};
