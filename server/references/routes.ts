import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { REFERENCE_TOO_LARGE } from "@shared/limits";
import {
  fromResultRequestSchema,
  referenceIdsRequestSchema,
  uploadedReferencesQuerySchema,
  type ReferenceLookupResponse,
  type RemoveReferencesResponse,
  type RestoreReferencesResponse,
} from "@shared/api/references";
import * as access from "../access/index.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { errorResponse, HttpError, invalid, notFound } from "../http/errors.ts";
import { referenceFromResult } from "./from-result.ts";
import { UPLOAD_RATE_LIMIT_RETRY_AFTER_SECONDS, withUploadGate } from "./gate.ts";
import { ownReferenceAudioUrl, ownReferenceImageUrl, ownReferences } from "./own.ts";
import { MAX_REFERENCE_MULTIPART_BYTES } from "./room.ts";
import { uploadReference } from "./upload.ts";
import { removeUploaded, restoreUploaded, uploadedReferences } from "./uploaded.ts";

const MAX_MULTIPART_BYTES = MAX_REFERENCE_MULTIPART_BYTES;

function parseContentLength(header: string | undefined): number | null {
  if (!header || !/^\d+$/.test(header.trim())) return null;
  const parsed = Number(header.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function uploadConcurrencyGuard(deps: AppDeps): MiddlewareHandler {
  return async (c, next) => {
    const contentLength = parseContentLength(c.req.header("content-length"));
    if (contentLength !== null && contentLength > MAX_MULTIPART_BYTES) {
      return errorResponse(c, new HttpError(413, "too_large", REFERENCE_TOO_LARGE));
    }
    try {
      await withUploadGate(deps, c.var.user.id, contentLength, () => next());
    } catch (error) {
      if (error instanceof HttpError && error.status === 429 && error.code === "rate_limited") {
        const response = errorResponse(c, error);
        response.headers.set("Retry-After", String(UPLOAD_RATE_LIMIT_RETRY_AFTER_SECONDS));
        return response;
      }
      throw error;
    }
  };
}

export const routes: ModuleRoutes = (app, deps) => {
  const user = access.requireUser(deps);
  app.get("/api/references", user, async (c) => c.json(await uploadedReferences(deps, c.var.user.id, uploadedReferencesQuerySchema.parse(c.req.query()))));

  app.post(
    "/api/references",
    user,
    uploadConcurrencyGuard(deps),
    bodyLimit({
      maxSize: MAX_MULTIPART_BYTES,
      onError: (c) => errorResponse(c, new HttpError(413, "too_large", REFERENCE_TOO_LARGE)),
    }),
    async (c) => {
      const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      if (!(body.file instanceof File)) throw invalid([{ path: "file", message: "Выберите картинку, видео или аудио" }]);
      const { created, reference } = await uploadReference(deps, c.var.user.id, body.file);
      return c.json(reference, created ? 201 : 200);
    },
  );

  app.post("/api/references/remove", user, async (c) => {
    const { ids } = referenceIdsRequestSchema.parse(await c.req.json().catch(() => ({})));
    return c.json({ removed: await removeUploaded(deps, c.var.user.id, ids) } satisfies RemoveReferencesResponse);
  });
  app.post("/api/references/restore", user, async (c) => {
    const { ids } = referenceIdsRequestSchema.parse(await c.req.json().catch(() => ({})));
    return c.json({ restored: await restoreUploaded(deps, c.var.user.id, ids) } satisfies RestoreReferencesResponse);
  });
  app.post("/api/references/lookup", user, async (c) => {
    const { ids } = referenceIdsRequestSchema.parse(await c.req.json().catch(() => ({})));
    return c.json({ items: [...(await ownReferences(deps, c.var.user.id, ids)).values()].map((i) => i.reference) } satisfies ReferenceLookupResponse);
  });

  const redirectMedia = (path: "/api/references/:id/image" | "/api/references/:id/audio", resolve: typeof ownReferenceImageUrl) =>
    app.get(path, user, async (c) => {
      const url = await resolve(deps, c.var.user.id, c.req.param("id"));
      if (!url) throw notFound();
      c.header("Cache-Control", "private, no-store");
      return c.redirect(url, 302);
    });
  redirectMedia("/api/references/:id/image", ownReferenceImageUrl);
  redirectMedia("/api/references/:id/audio", ownReferenceAudioUrl);

  app.post("/api/references/from-result", user, async (c) => {
    const { resultId, frame } = fromResultRequestSchema.parse(await c.req.json().catch(() => ({})));
    const { created, reference } = await referenceFromResult(deps, c.var.user.id, resultId, frame);
    return c.json(reference, created ? 201 : 200);
  });
};
