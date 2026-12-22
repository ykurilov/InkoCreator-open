import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MASK_AREAS, type ImageMask, type ImageMaskResponse, type MaskArea } from "@shared/api/image-masks";
import type { FeedItem } from "@shared/api/feed";
import { api } from "@/lib/api";
import { areaMaskError, type AreaMaskError } from "./area-mask-text";
import type { AreaMaskIds } from "./mask-draft";

export type AreaState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; mask: ImageMask }
  | { status: "empty" }
  | ({ status: "error" } & AreaMaskError);

export type AreaMasks = {
  states: Record<MaskArea, AreaState>;
  request: (area: MaskArea, again?: boolean) => void;
  ids: AreaMaskIds;
  urls: Record<string, string>;
};

const IDLE = Object.fromEntries(MASK_AREAS.map((area) => [area, { status: "idle" }])) as Record<MaskArea, AreaState>;
export const AREA_MASK_TIMEOUT_MS = 95_000;
const AREA_MASK_TIMEOUT_TEXT = "Выделение заняло слишком много времени. Попробуйте ещё раз";

export type AreaMaskController = {
  getStates: () => Record<MaskArea, AreaState>;
  request: (area: MaskArea, again?: boolean) => void;
  activate: () => void;
  dispose: () => void;
};

export function createAreaMaskController(
  sourceResultId: string,
  onChange: (states: Record<MaskArea, AreaState>) => void,
  options?: { timeoutMs?: number },
): AreaMaskController {
  const timeoutMs = options?.timeoutMs ?? AREA_MASK_TIMEOUT_MS;
  let states: Record<MaskArea, AreaState> = { ...IDLE };
  const controllers = new Map<MaskArea, AbortController>();
  const timers = new Map<MaskArea, ReturnType<typeof setTimeout>>();
  let disposed = false;

  const abortArea = (area: MaskArea) => {
    const prevTimer = timers.get(area);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      timers.delete(area);
    }
    const prevController = controllers.get(area);
    if (prevController) {
      controllers.delete(area);
      prevController.abort();
    }
  };

  const request = (area: MaskArea, again = false) => {
    if (disposed) return;
    const current = states[area];
    if ((!again && controllers.has(area)) || (current.status === "ready" && !again) || current.status === "empty" || (current.status === "error" && !current.retry)) return;
    if (controllers.has(area)) abortArea(area);
    const controller = new AbortController();
    let timedOut = false;
    controllers.set(area, controller);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(AREA_MASK_TIMEOUT_TEXT));
    }, timeoutMs);
    timers.set(area, timer);
    states = { ...states, [area]: { status: "loading" } };
    onChange(states);
    api<ImageMaskResponse>("/api/image-masks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceResultId, area }),
      signal: controller.signal,
    })
      .then(({ mask }) => (mask.status === "ready" && mask.url ? { status: "ready" as const, mask } : { status: "empty" as const }))
      .catch((failure: unknown) => ({
        status: "error" as const,
        ...(timedOut ? { text: AREA_MASK_TIMEOUT_TEXT, retry: true } : areaMaskError(failure)),
      }))
      .then((next: AreaState) => {
        clearTimeout(timer);
        if (timers.get(area) === timer) timers.delete(area);
        if (disposed || controllers.get(area) !== controller) return;
        controllers.delete(area);
        states = { ...states, [area]: next };
        onChange(states);
      });
  };

  const activate = () => {
    disposed = false;
  };

  const dispose = () => {
    disposed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
  };

  return { getStates: () => states, request, activate, dispose };
}

export function replaceAreaMaskController(
  previous: AreaMaskController | null,
  sourceResultId: string,
  onChange: (states: Record<MaskArea, AreaState>) => void,
  options?: { timeoutMs?: number },
): AreaMaskController {
  previous?.dispose();
  return createAreaMaskController(sourceResultId, onChange, options);
}

export function useAreaMasks(item: FeedItem): AreaMasks {
  const [states, setStates] = useState(IDLE);
  const ctlRef = useRef<AreaMaskController | null>(null);
  const itemIdRef = useRef(item.id);
  if (!ctlRef.current || itemIdRef.current !== item.id) {
    itemIdRef.current = item.id;
    ctlRef.current = replaceAreaMaskController(ctlRef.current, item.id, setStates);
  }

  useEffect(() => {
    const ctl = ctlRef.current!;
    ctl.activate();
    setStates(ctl.getStates());
    return () => ctl.dispose();
  }, [item.id]);

  const request = useCallback((area: MaskArea, again = false) => {
    ctlRef.current?.request(area, again);
  }, []);

  const ids = useMemo(() => {
    const out: AreaMaskIds = {};
    for (const area of MASK_AREAS) if (states[area].status === "ready") out[area] = states[area].mask.id;
    return out;
  }, [states]);

  const urls = useMemo(() => {
    const out: Record<string, string> = {};
    for (const state of Object.values(states)) if (state.status === "ready" && state.mask.url) out[state.mask.id] = state.mask.url;
    return out;
  }, [states]);

  return { states, request, ids, urls };
}
