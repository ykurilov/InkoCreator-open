import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button, Dialog } from "@ykurilov/ds-react";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import { useBackToClose } from "@/features/prompt-bar/sheet-gestures";
import { holdStaleReload } from "@/lib/staleBuildReload";
import { useFocusInside } from "../layers";
import { fitInside } from "./gl/histogram";

export type LeaveEditor = (proceed: () => void) => void;

export function makeCanvas(width: number, height: number, readFrequently = false) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return { canvas, ctx: canvas.getContext("2d", readFrequently ? { willReadFrequently: true } : undefined) };
}

export async function loadImage(src: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  await image.decode();
  return image;
}

export function drawScaled(source: CanvasImageSource, width: number, height: number) {
  const { canvas, ctx } = makeCanvas(width, height, true);
  if (!ctx) throw new Error("Холст недоступен");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  return { canvas, ctx };
}

export async function canvasToJpegUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  return blob ? URL.createObjectURL(blob) : null;
}

export async function decodePixels(src: string, longSide: number, clampUp = true): Promise<Pixels> {
  const image = await loadImage(src);
  const { width, height } = clampUp
    ? fitInside(image.naturalWidth, image.naturalHeight, longSide)
    : (() => {
        const s = longSide / Math.max(image.naturalWidth, image.naturalHeight);
        return { width: Math.max(1, Math.round(image.naturalWidth * s)), height: Math.max(1, Math.round(image.naturalHeight * s)) };
      })();
  const { ctx } = drawScaled(image, width, height);
  return { data: ctx.getImageData(0, 0, width, height).data, width, height, channels: 4 };
}

export async function decodeGrayMask(src: string, longSide?: number): Promise<AreaMaskImage> {
  const pixels = longSide
    ? await decodePixels(src, longSide, false)
    : await (async () => {
        const image = await loadImage(src);
        const { naturalWidth: width, naturalHeight: height } = image;
        const { ctx } = makeCanvas(width, height, true);
        if (!ctx) throw new Error("Холст недоступен");
        ctx.drawImage(image, 0, 0);
        return { data: ctx.getImageData(0, 0, width, height).data, width, height, channels: 4 as const };
      })();
  const data = new Uint8Array(pixels.width * pixels.height);
  for (let i = 0; i < data.length; i += 1) data[i] = pixels.data[i * 4]!;
  return { data, width: pixels.width, height: pixels.height };
}

export function useBeforeUnload(active: boolean | RefObject<boolean> | (() => boolean)) {
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const current = activeRef.current;
      const warn = typeof current === "function" ? current() : typeof current === "boolean" ? current : current.current;
      if (!warn) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
}

export function useEditorShell({
  onClose, leaveRef, savingRef, unsavedRef, rootRef, openMenuRef,
}: {
  onClose: () => void; leaveRef?: RefObject<LeaveEditor | null>; savingRef: RefObject<boolean>;
  unsavedRef: RefObject<boolean>; rootRef: RefObject<HTMLDivElement | null>; openMenuRef?: RefObject<(() => void) | null>;
}) {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [leaving, setLeaving] = useState<{ proceed: () => void } | null>(null);
  const requestLeave = useCallback<LeaveEditor>((proceed) => {
    if (savingRef.current || !unsavedRef.current) return proceed();
    setLeaving({ proceed });
  }, [savingRef, unsavedRef]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const close = useCallback(() => requestLeave(() => closeRef.current()), [requestLeave]);
  useEffect(() => {
    if (!leaveRef) return undefined;
    leaveRef.current = requestLeave;
    return () => { if (leaveRef.current === requestLeave) leaveRef.current = null; };
  }, [leaveRef, requestLeave]);
  useEffect(() => holdStaleReload(), []);
  useBeforeUnload(() => unsavedRef.current || savingRef.current);
  const backRef = useRef<{ open: () => void } | null>(null);
  const onBack = useCallback((open: boolean) => {
    if (open) return;
    const closeMenu = openMenuRef?.current;
    if (!savingRef.current && !closeMenu && !unsavedRef.current) return closeRef.current();
    backRef.current?.open();
    if (savingRef.current) return;
    if (closeMenu) closeMenu();
    else setLeaving((asked) => (asked ? null : { proceed: () => closeRef.current() }));
  }, [openMenuRef, savingRef, unsavedRef]);
  backRef.current = useBackToClose(true, onBack);
  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, [rootRef]);
  useFocusInside(rootRef);
  return { mounted, leaving, setLeaving, close };
}

export function useCanvasDeleteUndo(enabled: boolean, onRemove: () => void, onUndo: () => void) {
  const ref = useRef({ onRemove, onUndo });
  ref.current = { onRemove, onUndo };
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        if (target?.closest?.("button, a[href], [role='slider']")) return;
        e.preventDefault();
        ref.current.onRemove();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        ref.current.onUndo();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled]);
}

export function DiscardDialog({
  leaving, onClose, testPrefix,
}: { leaving: { proceed: () => void } | null; onClose: () => void; testPrefix: string }) {
  return (
    <Dialog
      open={leaving !== null}
      onClose={onClose}
      title="Выбросить правку?"
      actions={
        <>
          <Button variant="danger" onClick={() => { const p = leaving?.proceed; onClose(); p?.(); }} data-testid={`${testPrefix}-discard`}>Выбросить</Button>
          <Button variant="outline" onClick={onClose} data-autofocus data-testid={`${testPrefix}-discard-stay`}>Остаться</Button>
        </>
      }
    >
      Изменения не сохранены и пропадут.
    </Dialog>
  );
}
