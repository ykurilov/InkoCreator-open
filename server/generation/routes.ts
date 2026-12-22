import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { CROP_MODEL_ID } from "@shared/api/crop";
import { COLOR_MODEL_ID } from "@shared/api/image-edit";
import { BACKGROUND_MODEL_ID, LAYERS_MODEL_ID } from "@shared/api/edit-kinds";
import type { GenerationDetails } from "@shared/api/generations";
import { failureMessage } from "@shared/failures";
import * as access from "../access/index.ts";
import { creditOperations, generations, results, type GenerationParams } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { feedItemsOfGeneration, liveFeedItem, upscalesOfGeneration } from "../feed/index.ts";
import { notFound } from "../http/errors.ts";
import * as references from "../references/index.ts";
import { expiredRefundFailureOptions, expiredRefundLoss } from "./accept.ts";
import { launchEdit } from "./brush-edit.ts";
import { launchGeneration, type LaunchOutcome } from "./launch.ts";

const SOURCE_DETAIL_KEYS: Record<string, "crop" | "color" | "layers" | "background"> = {
  [CROP_MODEL_ID]: "crop",
  [COLOR_MODEL_ID]: "color",
  [LAYERS_MODEL_ID]: "layers",
  [BACKGROUND_MODEL_ID]: "background",
};

function publicGenerationParams(params: GenerationParams): GenerationParams {
  const copy = { ...(params as Record<string, unknown>) };
  delete copy.retryAfterAt;
  delete copy.studioOrigin;
  if (copy.kind !== "video" && copy.upscale && typeof copy.upscale === "object") {
    const upscale = { ...(copy.upscale as Record<string, unknown>) };
    delete upscale.earlierCostUsd;
    copy.upscale = upscale;
  }
  return copy as GenerationParams;
}

export async function generationDetails(deps: AppDeps, userId: string, id: string): Promise<GenerationDetails> {
  if (!z.uuid().safeParse(id).success) throw notFound();
  const [generation] = await deps.db.select().from(generations).where(and(eq(generations.id, id), eq(generations.userId, userId)));
  if (!generation) throw notFound();
  const refundRows = await deps.db
    .select({ variantIndex: creditOperations.variantIndex, amount: creditOperations.amount, reason: creditOperations.reason })
    .from(creditOperations)
    .where(and(eq(creditOperations.generationId, id), eq(creditOperations.kind, "refund")));
  const variants = generation.errorCode
    ? await deps.db.select({ id: results.id, status: results.status, variantIndex: results.variantIndex }).from(results).where(eq(results.generationId, id))
    : [];
  const refunded = refundRows.reduce((s, r) => s + r.amount, 0);
  const refundLoss = await expiredRefundLoss(deps.db, generation, generation.status, generation.errorCode, variants, refundRows);

  const upscale = generation.params.kind !== "video" ? generation.params.upscale : undefined;
  const sourceDetailKey = SOURCE_DETAIL_KEYS[generation.modelId];
  const needsSource = upscale !== undefined || sourceDetailKey !== undefined;
  const source = needsSource && generation.sourceResultId ? await liveFeedItem(deps, userId, generation.sourceResultId) : null;

  return {
    id: generation.id,
    kind: generation.kind,
    status: generation.status,
    prompt: generation.prompt,
    modelId: generation.modelId,
    params: publicGenerationParams(generation.params),
    count: generation.count,
    priceTotal: generation.priceTotal,
    refunded,
    createdAt: generation.createdAt.toISOString(),
    error: generation.errorCode
      ? { code: generation.errorCode, message: failureMessage(generation.errorCode, generation.kind, expiredRefundFailureOptions(refundLoss)) }
      : null,
    ...(generation.kind === "video" ? { frames: await references.framesForGeneration(deps, id) } : {}),
    references: await references.listForGeneration(deps, id),
    results: await feedItemsOfGeneration(deps, id),
    ...(upscale !== undefined
      ? { upscale: { factor: upscale.factor, ...(upscale.level ? { level: upscale.level } : {}), upscalerId: generation.modelId, sourceResultId: generation.sourceResultId, source } }
      : {}),
    ...(sourceDetailKey ? { [sourceDetailKey]: { sourceResultId: generation.sourceResultId, source } } : {}),
    upscales: await upscalesOfGeneration(deps, userId, id),
  };
}

export function generationRoutes(onLaunched: () => void): ModuleRoutes {
  return (app, deps) => {
    const postLaunch = (path: string, launcher: (d: AppDeps, userId: string, body: unknown) => Promise<LaunchOutcome>) =>
      app.post(path, access.requireUser(deps), async (c) => {
        const outcome = await launcher(deps, c.var.user.id, await c.req.json().catch(() => ({})));
        if (outcome.created || outcome.response.generation.status === "queued") onLaunched();
        return c.json(outcome.response, outcome.created ? 201 : 200);
      });

    postLaunch("/api/generations", launchGeneration);
    postLaunch("/api/edits", launchEdit);

    app.get("/api/generations/:id", access.requireUser(deps), async (c) => c.json(await generationDetails(deps, c.var.user.id, c.req.param("id"))));
  };
}
