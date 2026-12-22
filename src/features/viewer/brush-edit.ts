import type { QueryClient } from "@tanstack/react-query";
import type { FeedItem } from "@shared/api/feed";
import { editBlockerOf, editModelPrompt, editPriceOf, editReferenceLimit, type EditAction } from "@shared/brush-edit";
import type { PublicCatalog } from "@shared/catalog-core";
import type { Annotation } from "@shared/photo-edit/annotations";
import { modelPromptIssue } from "@shared/model-mentions";
import { submitLaunch, type LaunchResult } from "@/features/prompt-bar/launch";
import type { PromptSettings } from "@/features/prompt-bar/store";
import { zoneOps, type BrushStroke, type BrushZone } from "./brush-zones";
import { makeCanvas } from "./editor/editor-shared";

export type { BrushStroke, BrushZone } from "./brush-zones";

const MASK_LONG_SIDE = 2048;
const TINTS_PER_MASK = 6;
const tints = new WeakMap<object, Map<string, HTMLCanvasElement>>();

export const canBrushEdit = (item: FeedItem) => item.kind === "image" && item.status === "ready" && item.svgUrl === undefined && !item.animated;

function scaledSize(width: number, height: number, maxSide: number) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function tinted(alpha: CanvasImageSource, width: number, height: number, color: string): HTMLCanvasElement {
  const key = `${width}x${height}${color}`;
  let kept = tints.get(alpha);
  if (!kept) tints.set(alpha, (kept = new Map()));
  const ready = kept.get(key);
  if (ready) return ready;
  const { canvas, ctx } = makeCanvas(width, height);
  if (ctx) {
    ctx.drawImage(alpha, 0, 0, width, height);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
  }
  if (kept.size >= TINTS_PER_MASK) kept.delete(kept.keys().next().value!);
  kept.set(key, canvas);
  return canvas;
}

export function drawZone(ctx: CanvasRenderingContext2D, strokes: readonly BrushStroke[], zone: BrushZone, width: number, height: number, color: string) {
  ctx.clearRect(0, 0, width, height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const { stroke, op } of zoneOps(strokes, zone)) {
    ctx.globalCompositeOperation = op === "cut" ? "destination-out" : "source-over";
    if (stroke.area) {
      ctx.drawImage(op === "cut" ? stroke.area.alpha : tinted(stroke.area.alpha, width, height, color), 0, 0, width, height);
      continue;
    }
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    const radius = (stroke.size * width) / 2;
    const [first, ...rest] = stroke.points;
    if (!first) continue;
    ctx.beginPath();
    if (rest.length === 0) {
      ctx.arc(first.x * width, first.y * height, radius, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.lineWidth = radius * 2;
      ctx.moveTo(first.x * width, first.y * height);
      for (const p of rest) ctx.lineTo(p.x * width, p.y * height);
      ctx.stroke();
    }
  }
  ctx.globalCompositeOperation = "source-over";
}

export function drawPicture(ctx: CanvasRenderingContext2D, image: CanvasImageSource | null, strokes: readonly BrushStroke[], scratch: HTMLCanvasElement) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  if (!image) return;
  ctx.drawImage(image, 0, 0, width, height);
  if (scratch.width !== width || scratch.height !== height) {
    scratch.width = width;
    scratch.height = height;
  }
  const mask = scratch.getContext("2d");
  if (!mask) return;
  drawZone(mask, strokes, "erase", width, height, "#fff");
  ctx.globalCompositeOperation = "destination-out";
  ctx.drawImage(scratch, 0, 0);
  ctx.globalCompositeOperation = "source-over";
}

export const maskSizeOf = (width: number, height: number) => scaledSize(width, height, MASK_LONG_SIDE);

export function maskDataUrl(strokes: readonly BrushStroke[], zone: BrushZone, width: number, height: number): string {
  const size = maskSizeOf(width, height);
  const { canvas, ctx } = makeCanvas(size.width, size.height);
  if (!ctx) throw new Error("Холст недоступен");
  drawZone(ctx, strokes, zone, size.width, size.height, "#fff");
  return canvas.toDataURL("image/png");
}

export function hasZone(strokes: readonly BrushStroke[], zone: BrushZone, width: number, height: number): boolean {
  if (!zoneOps(strokes, zone).some((o) => o.op === "add")) return false;
  const { width: w, height: h } = scaledSize(width, height, 256);
  const { ctx } = makeCanvas(w, h, true);
  if (!ctx) return true;
  drawZone(ctx, strokes, zone, w, h, "#fff");
  const data = ctx.getImageData(0, 0, w, h).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]! >= 128) return true;
  return false;
}

type EditSettings = Pick<PromptSettings, "modelId" | "quality" | "resolution" | "count">;
export type EditQuote = { modelName: string; price: number | null; blocker: string | null };
export type EditAsk = {
  prompt: string;
  action: EditAction;
  references: number;
  notes?: readonly Annotation[];
  notesOnly?: boolean;
  whole?: boolean;
};

export function editQuoteOf(item: FeedItem, settings: EditSettings, ask: EditAsk, catalog: PublicCatalog): EditQuote {
  const model = catalog.models.find((m) => m.id === settings.modelId);
  if (!model) return { modelName: settings.modelId, price: null, blocker: "Выберите модель картинок" };
  const blocked = (blocker: string): EditQuote => ({ modelName: model.name, price: null, blocker });
  const blocker =
    editBlockerOf(model)
    ?? editReferenceLimit(model, ask.references, ask)!.message;
  if (blocker) return blocked(blocker);
  const price = editPriceOf({ ...settings, ...ask, source: { width: item.width, height: item.height } }, catalog.markup, catalog.priceTable, catalog.models);
  if (price === null) return blocked("С этими настройками править нельзя — смените разрешение или качество");
  const issue =
    ask.action === "edit" && (ask.prompt.trim() || ask.notes?.length)
      ? modelPromptIssue(model.id, editModelPrompt(ask.prompt, { references: ask.references, notes: ask.notes, notesOnly: ask.notesOnly, whole: ask.whole }))
      : null;
  return { modelName: model.name, price, blocker: issue };
}

export const editUnavailable = (model: PublicCatalog["models"][number]): string | null =>
  editBlockerOf(model) ? "Не умеет править по картинке" : null;

export type EditDraft = EditSettings & {
  action: EditAction;
  prompt: string;
  referenceIds: string[];
  keepRest: boolean;
  mask: string;
  annotations?: readonly Annotation[];
  notesOnly?: boolean;
  expectedPrice: number;
};

export function launchBrushEdit(client: QueryClient, item: FeedItem, draft: EditDraft): Promise<LaunchResult> {
  return submitLaunch(
    client,
    "/api/edits",
    {
      sourceResultId: item.id,
      action: draft.action,
      prompt: draft.action === "remove" ? "" : draft.prompt.trim(),
      referenceIds: draft.referenceIds,
      modelId: draft.modelId,
      ...(draft.quality ? { quality: draft.quality } : {}),
      resolution: draft.resolution,
      count: draft.count,
      keepRest: draft.keepRest,
      mask: draft.mask,
      ...(draft.action === "edit" && draft.annotations?.length ? { annotations: draft.annotations, ...(draft.notesOnly ? { notesOnly: true } : {}) } : {}),
      expectedPrice: draft.expectedPrice,
    },
    "Не хватает кредитов на правку",
  );
}
