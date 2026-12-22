import { useCallback, useEffect, useState } from "react";
import { cleanSvg, findLayers, SVG_LAYERS_MAX_BYTES, type SvgElement, type SvgLayer } from "@shared/svg-layers";
import { parseCheckedSvg } from "./dom-check";

export type SvgSource =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "unreadable"; reason: "too_large" | "broken" }
  | { state: "ready"; root: SvgElement; live: SVGSVGElement; layers: SvgLayer[] };

export async function loadSvgSource(url: string, signal?: AbortSignal): Promise<SvgSource> {
  let text: string;
  try {
    const response = await fetch(url, { credentials: "include", signal });
    if (!response.ok) return { state: "failed" };
    if (Number(response.headers.get("content-length") ?? 0) > SVG_LAYERS_MAX_BYTES) return { state: "unreadable", reason: "too_large" };
    text = await response.text();
  } catch {
    return { state: "failed" };
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const clean = cleanSvg(text);
  if (!clean.ok) return { state: "unreadable", reason: clean.reason === "too_large" ? "too_large" : "broken" };
  const live = parseCheckedSvg(clean.svg, clean.root);
  return live ? { state: "ready", root: clean.root, live, layers: findLayers(clean.root) } : { state: "unreadable", reason: "broken" };
}

export function useSvgSource(url: string): { source: SvgSource; retry: () => void } {
  const [source, setSource] = useState<SvgSource>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setSource({ state: "loading" });
    void loadSvgSource(url, abort.signal).then((next) => { if (!abort.signal.aborted) setSource(next); });
    return () => abort.abort();
  }, [url, attempt]);
  return { source, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
