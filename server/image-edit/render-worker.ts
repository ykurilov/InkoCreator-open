// Worker-поток сохранения правки: крупные слои/маски или полосы кадра в общей памяти.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { parentPort } from "node:worker_threads";
import { compileRecipe } from "../../shared/photo-edit/compile.ts";
import { coarseLayersOf, LayerScratch, type CoarseLayers, type Region } from "../../shared/photo-edit/layers.ts";
import { maskWeightsOf, prepareMasks, type AreaMaskImages, type PreparedMasks } from "../../shared/photo-edit/masks.ts";
import { prepareRender, renderStrip } from "../../shared/photo-edit/pixel.ts";
import type { Pixels } from "../../shared/photo-edit/pixels.ts";
import type { EditRecipe } from "../../shared/photo-edit/recipe.ts";

export type SharedPixels = { buffer: SharedArrayBuffer; width: number; height: number; channels: 3 | 4 };
export type RenderTask =
  | { kind: "coarse"; source: SharedPixels; recipe: EditRecipe; areas: AreaMaskImages }
  | { kind: "rows"; source: SharedPixels; recipe: EditRecipe; coarse: CoarseLayers; masks: PreparedMasks | null; frame: Region; out: SharedPixels; y0: number; y1: number };
export const WORKER_STRIP_ROWS = 256;
export type RenderReply = { ok: true; coarse?: CoarseLayers; masks?: PreparedMasks | null } | { ok: false; message: string };

const scratch = new LayerScratch();
const sharedPlane = (n: number) => new Float32Array(new SharedArrayBuffer(n * Float32Array.BYTES_PER_ELEMENT));
const pixelsOf = ({ buffer, width, height, channels }: SharedPixels): Pixels => ({ data: new Uint8Array(buffer, 0, width * height * channels), width, height, channels });

function run(task: RenderTask): { reply: RenderReply; transfer: ArrayBuffer[] } {
  const edit = compileRecipe(task.recipe), source = pixelsOf(task.source);
  if (task.kind === "coarse") {
    const coarse = coarseLayersOf(source, edit.needs);
    const masks = task.recipe.masks?.length ? prepareMasks(task.recipe.masks, source, task.areas, sharedPlane) : null;
    const transfer = [coarse.tone, coarse.clarity, coarse.haze].flatMap((l) => (l ? [l.a.buffer as ArrayBuffer, l.b.buffer as ArrayBuffer] : []));
    return { reply: { ok: true, coarse, masks }, transfer };
  }
  const plan = prepareRender(source, edit, { frame: task.frame, coarse: task.coarse, scratch });
  const out = pixelsOf(task.out), weights = task.masks ? maskWeightsOf(task.masks, source, task.frame) : undefined;
  for (let y = task.y0; y < task.y1; y += WORKER_STRIP_ROWS) renderStrip(plan, y, Math.min(task.y1, y + WORKER_STRIP_ROWS), out, weights);
  return { reply: { ok: true }, transfer: [] };
}

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

parentPort?.on("message", (task: RenderTask) => {
  try {
    const { reply, transfer } = run(task);
    parentPort!.postMessage(reply, transfer);
  } catch (error) {
    parentPort!.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) } satisfies RenderReply);
  }
  setImmediate(collect);
});
