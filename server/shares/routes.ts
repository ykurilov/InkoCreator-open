// Маршруты публикаций: владелец (/api/results/:id/share), админ (/api/admin/shares*), открытые (/w/:token*).
import { createHash } from "node:crypto";
import type { Context } from "hono";
import sharp from "sharp";
import { z } from "zod";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";
import { SHARE_TOKEN_PATTERN, type AdminShareList, type ShareStatus } from "@shared/api/shares";
import * as access from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { readFile, streamFile } from "../files/index.ts";
import { baseUrlOf } from "../http/base-url.ts";
import { notFound } from "../http/errors.ts";
import { createOgCache } from "./og-cache.ts";
import { OG_IMAGE_MAX, renderGonePage, renderSharePage } from "./page.tsx";
import { adminShares, adminUnpublish, publishedWork, publishWork, shareStatus, shareUrlOf, unpublishWork, type PublishedWork } from "./store.ts";

const NOINDEX = { "X-Robots-Tag": "noindex, nofollow" };
const REVALIDATE = { ...NOINDEX, "Cache-Control": "no-cache" };

function idParam(c: Context): string {
  const parsed = z.uuid().safeParse(c.req.param("id"));
  if (!parsed.success) throw notFound();
  return parsed.data;
}

const extensionOf = (key: string) => /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase() ?? "bin";
const etagOf = (token: string, key: string, variant: string) =>
  `"${createHash("sha256").update(`${token}:${key}:${variant}`).digest("base64url").slice(0, 27)}"`;
const notModified = (c: Context, etag: string) => c.req.header("if-none-match") === etag;

export const routes: ModuleRoutes = (app, deps) => {
  const ogImages = createOgCache();
  const renderOgImage = async (key: string): Promise<Buffer> => {
    const source = await readFile(deps.config, key);
    if (!source) throw new Error(`Нет файла превью ${key}`);
    return sharp(source.data)
      .rotate().resize({ width: OG_IMAGE_MAX, height: OG_IMAGE_MAX, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
  };

  const gone = (c: Context) => {
    c.header("X-Robots-Tag", NOINDEX["X-Robots-Tag"]);
    c.header("Cache-Control", "no-store");
    return c.html(renderGonePage(`${baseUrlOf(deps, c)}/`), 404);
  };

  const workOf = async (c: Context): Promise<PublishedWork | null> => {
    const token = c.req.param("token") ?? "";
    return SHARE_TOKEN_PATTERN.test(token) ? publishedWork(deps, token) : null;
  };

  app.get("/api/results/:id/share", access.requireUser(deps), async (c) =>
    c.json((await shareStatus(deps, baseUrlOf(deps, c), c.var.user.id, idParam(c))) satisfies ShareStatus));
  app.post("/api/results/:id/share", access.requireUser(deps), async (c) =>
    c.json((await publishWork(deps, baseUrlOf(deps, c), c.var.user.id, idParam(c))) satisfies ShareStatus));
  app.delete("/api/results/:id/share", access.requireUser(deps), async (c) => {
    await unpublishWork(deps, c.var.user.id, idParam(c));
    return c.body(null, 204);
  });

  app.get("/api/admin/shares", access.requireAdmin(deps), async (c) =>
    c.json({ shares: await adminShares(deps, baseUrlOf(deps, c)) } satisfies AdminShareList));
  app.delete("/api/admin/shares/:token", access.requireAdmin(deps), async (c) => {
    const token = c.req.param("token");
    if (!SHARE_TOKEN_PATTERN.test(token)) throw notFound();
    await adminUnpublish(deps, token);
    return c.body(null, 204);
  });

  app.get("/w/:token", async (c) => {
    const work = await workOf(c);
    if (!work) return gone(c);
    const baseUrl = baseUrlOf(deps, c);
    c.header("X-Robots-Tag", NOINDEX["X-Robots-Tag"]);
    c.header("Cache-Control", "no-cache");
    return c.html(renderSharePage({
      kind: work.kind, pageUrl: shareUrlOf(baseUrl, work.token), path: `/w/${work.token}`,
      baseUrl, width: work.width, height: work.height, madeInHref: `${baseUrl}/`, fileExpired: work.fileExpired,
    }));
  });

  app.get("/w/:token/", (c) => {
    const token = c.req.param("token");
    return SHARE_TOKEN_PATTERN.test(token) ? c.redirect(`/w/${token}`, 301) : gone(c);
  });

  app.get("/w/:token/file", async (c) => {
    const work = await workOf(c);
    if (!work) return gone(c);
    if (work.fileExpired || !work.originalKey) {
      c.header("X-Robots-Tag", NOINDEX["X-Robots-Tag"]);
      c.header("Cache-Control", "no-store");
      return c.json({ error: "video_expired", message: VIDEO_EXPIRED_MESSAGE }, 410);
    }
    const etag = etagOf(work.token, work.originalKey, "file");
    if (notModified(c, etag)) return c.body(null, 304, { ...REVALIDATE, ETag: etag });
    const response = await streamFile(deps.config, work.originalKey, c.req.header("range"), {
      ...REVALIDATE, ETag: etag, "Content-Disposition": `inline; filename="inkocreator.${extensionOf(work.originalKey)}"`,
    });
    return response.status === 404 ? gone(c) : response;
  });

  app.get("/w/:token/preview", async (c) => {
    const work = await workOf(c), key = work?.previewKey;
    if (!work || !key) return gone(c);
    const etag = etagOf(work.token, key, "preview");
    if (notModified(c, etag)) return c.body(null, 304, { ...REVALIDATE, ETag: etag });
    const response = await streamFile(deps.config, key, undefined, { ...REVALIDATE, ETag: etag });
    return response.status === 404 ? gone(c) : response;
  });

  app.get("/w/:token/og.jpg", async (c) => {
    const work = await workOf(c), key = work?.previewKey ?? (work?.kind === "image" ? work.originalKey : null);
    if (!work || !key) return gone(c);
    const etag = etagOf(work.token, key, "og");
    if (notModified(c, etag)) return c.body(null, 304, { ...REVALIDATE, ETag: etag });
    const jpeg = await ogImages.get(`${work.token}:${key}`, () => renderOgImage(key)).catch(() => null);
    return jpeg ? c.body(new Uint8Array(jpeg), 200, { ...REVALIDATE, ETag: etag, "Content-Type": "image/jpeg" }) : gone(c);
  });
};
