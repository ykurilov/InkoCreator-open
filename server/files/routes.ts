import { fileViewer, mayViewFile } from "../access/index.ts";
import type { ModuleRoutes } from "../deps.ts";
import { isSafeKey, verifyFileSignature } from "./storage.ts";
import { streamFile } from "./stream.ts";

const FILE_CACHE = { "Cache-Control": "private, max-age=31536000, immutable" };
const SIGNED_FILE_CACHE = { "Cache-Control": "private, no-store" };

export const routes: ModuleRoutes = (app, deps) => {
  app.get("/files/*", async (c) => {
    let key: string | null;
    try { key = decodeURIComponent(c.req.path.slice("/files/".length)); } catch { key = null; }
    const denied = () => c.body(null, 404, { "Cache-Control": "no-store" });
    if (key === null || !isSafeKey(key)) return denied();
    const sig = c.req.query("sig");
    const isSigned = sig !== undefined || c.req.query("exp") !== undefined;
    if (isSigned) {
      if (!verifyFileSignature(deps.config.files.urlSecret, key, Number(c.req.query("exp")), sig ?? "", deps.clock.now())) return denied();
    } else {
      const viewer = await fileViewer(c, deps);
      if (!viewer || !mayViewFile(viewer, key)) return denied();
    }
    return streamFile(deps.config, key, c.req.header("Range"), isSigned ? SIGNED_FILE_CACHE : FILE_CACHE);
  });
};
