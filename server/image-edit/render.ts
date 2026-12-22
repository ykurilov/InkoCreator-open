// Пул из двух worker-потоков для рендера рецепта 018.
import { Worker } from "node:worker_threads";
import { compileRecipe } from "@shared/photo-edit/compile";
import type { CoarseLayers, Region } from "@shared/photo-edit/layers";
import type { AreaMaskImages, PreparedMasks } from "@shared/photo-edit/masks";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import { WORKER_STRIP_ROWS, type RenderReply, type RenderTask, type SharedPixels } from "./render-worker.ts";

export const RENDER_THREADS = 2;
const PIECES_PER_THREAD = 2;
const IDLE_MS = 30_000;
const NO_COARSE: CoarseLayers = { width: 1, height: 1, tone: null, clarity: null, haze: null };

type Job = { task: RenderTask; resolve: (reply: RenderReply & { ok: true }) => void; reject: (error: Error) => void };
type Slot = { worker: Worker; job: Job | null; idle: ReturnType<typeof setTimeout> | null };

const queue: Job[] = [];
const slots: Slot[] = [];

function startWorker(): Slot {
  const worker = new Worker(new URL("./render-worker.ts", import.meta.url), { execArgv: ["--import", "tsx"] });
  const slot: Slot = { worker, job: null, idle: null };
  worker.unref();
  worker.on("message", (reply: RenderReply) => finish(slot, reply.ok ? null : new Error(reply.message), reply));
  worker.on("error", (error) => replace(slot, error));
  worker.on("exit", (code) => replace(slot, new Error(`Поток сохранения остановился (${code})`)));
  return slot;
}

function retire(slot: Slot) {
  const index = slots.indexOf(slot);
  if (index < 0 || slot.job) return;
  slots.splice(index, 1);
  void slot.worker.terminate();
}

function replace(slot: Slot, error: Error) {
  const index = slots.indexOf(slot);
  if (index < 0) return;
  slots.splice(index, 1);
  slot.job?.reject(error);
  slot.job = null;
  if (slot.idle) clearTimeout(slot.idle);
  void slot.worker.terminate();
  next();
}

function finish(slot: Slot, error: Error | null, reply: RenderReply) {
  const job = slot.job;
  slot.job = null;
  slot.worker.unref();
  if (job) {
    if (error || !reply.ok) job.reject(error ?? new Error("Поток сохранения не справился"));
    else job.resolve(reply);
  }
  next();
  if (!slot.job && slots.includes(slot)) {
    slot.idle = setTimeout(() => retire(slot), IDLE_MS);
    slot.idle.unref();
  }
}

function next() {
  while (queue.length) {
    let slot = slots.find((s) => !s.job);
    if (!slot && slots.length < RENDER_THREADS) slots.push((slot = startWorker()));
    if (!slot) return;
    const job = queue.shift()!;
    slot.job = job;
    if (slot.idle) clearTimeout(slot.idle);
    slot.idle = null;
    slot.worker.ref();
    slot.worker.postMessage(job.task);
  }
}

const runTask = (task: RenderTask) => new Promise<RenderReply & { ok: true }>((resolve, reject) => { queue.push({ task, resolve, reject }); next(); });

export async function renderRecipe(
  source: SharedPixels, recipe: EditRecipe, frame?: Region, areas: AreaMaskImages = {}, outBuffer?: SharedArrayBuffer,
): Promise<SharedPixels> {
  const region = frame ?? { left: 0, top: 0, width: source.width, height: source.height };
  const bytes = region.width * region.height * source.channels;
  if (outBuffer && outBuffer.byteLength < bytes) throw new RangeError("Память под кадр меньше кадра");
  const out: SharedPixels = { buffer: outBuffer ?? new SharedArrayBuffer(bytes), width: region.width, height: region.height, channels: source.channels };
  const { needs } = compileRecipe(recipe);
  let coarse = NO_COARSE, masks: PreparedMasks | null = null;
  if (needs.tone || needs.clarity || needs.haze || recipe.masks?.length) {
    const reply = await runTask({ kind: "coarse", source, recipe, areas });
    coarse = reply.coarse!;
    masks = reply.masks ?? null;
  }
  const strips = Math.ceil(region.height / WORKER_STRIP_ROWS);
  const pieces = Math.min(strips, RENDER_THREADS * PIECES_PER_THREAD);
  const bounds = Array.from({ length: pieces + 1 }, (_, i) => Math.min(region.height, Math.round((strips * i) / pieces) * WORKER_STRIP_ROWS));
  const done = await Promise.allSettled(
    bounds.slice(0, -1).map((y0, i) => runTask({ kind: "rows", source, recipe, coarse, masks, frame: region, out, y0, y1: bounds[i + 1]! })),
  );
  const failed = done.find((p) => p.status === "rejected");
  if (failed) throw failed.reason;
  return out;
}
