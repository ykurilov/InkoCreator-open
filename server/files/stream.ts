import type { Config } from "../config.ts";
import { parseRangeHeader } from "./range.ts";
import { storageFor } from "./storage-for.ts";

const SVG_LOCKDOWN = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  "X-Content-Type-Options": "nosniff",
};

export async function streamFile(config: Config, key: string, rangeHeader: string | undefined, headers: Record<string, string>): Promise<Response> {
  const file = await storageFor(config).open(key, parseRangeHeader(rangeHeader));
  if (!file) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  if ("unsatisfiable" in file) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}`, "Cache-Control": "no-store" } });

  const common = { "Content-Type": file.mime, "Accept-Ranges": "bytes", ...(file.mime === "image/svg+xml" ? SVG_LOCKDOWN : {}), ...headers };
  if (!file.range) return new Response(file.body, { status: 200, headers: { ...common, "Content-Length": String(file.size) } });
  return new Response(file.body, {
    status: 206,
    headers: { ...common, "Content-Length": String(file.range.end - file.range.start + 1), "Content-Range": `bytes ${file.range.start}-${file.range.end}/${file.size}` },
  });
}
