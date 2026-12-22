import { compileRecipe, type CompiledEdit } from "@shared/photo-edit/compile";
import type { CropFrame, CropSize } from "@shared/crop";
import type { CoarseLayers, FineLayers, Region } from "@shared/photo-edit/layers";
import type { AreaMaskImage, Histogram, Pixels } from "@shared/photo-edit/pixels";
import type { Mask } from "@shared/photo-edit/recipe";
import { canvasToJpegUrl, decodeGrayMask, decodePixels, drawScaled, makeCanvas } from "../editor-shared";
import { HISTOGRAM_SIDE, fitInside, histogramOf, shrinkNearest } from "./histogram";
import { jobRunner, type JobReply, type JobRequest } from "./preview-jobs";
import { GlRenderer, hasWebGl2 } from "./renderer";

export const WORKING_SIDE = { desktop: 2048, phone: 1600, cpu: 800 } as const;
const HISTOGRAM_EVERY = 100;
const NEUTRAL = compileRecipe({ v: 2 });

export type PreviewState = "loading" | "ready" | "failed";
export type PreviewView = { edit: CompiledEdit; masks: readonly Mask[]; showMask: string | null; frame: CropFrame | null; before: boolean };
export type PreviewListener = { state: (state: PreviewState) => void; histogram: (histogram: Histogram) => void; replaceCanvas: () => void };

type Jobs = { post: (request: JobRequest, transfer?: Transferable[]) => void; close: () => void };

function startJobs(onReply: (reply: JobReply) => void): Jobs {
  try {
    const worker = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<JobReply>) => onReply(event.data);
    return { post: (request, transfer) => worker.postMessage(request, { transfer: transfer ?? [] }), close: () => worker.terminate() };
  } catch {
    let closed = false;
    const run = jobRunner((reply) => !closed && onReply(reply));
    return { post: (request) => void setTimeout(() => !closed && run(request), 0), close: () => (closed = true) };
  }
}

const toImageData = (pixels: Pixels) =>
  new ImageData(new Uint8ClampedArray(pixels.data.buffer as ArrayBuffer, pixels.data.byteOffset, pixels.data.byteLength), pixels.width, pixels.height);

const decodeCopy = (src: string, longSide: number) => decodePixels(src, longSide, true);
const decodeAreaMask = (src: string) => decodeGrayMask(src);

function sameShapes(a: readonly Mask[], b: readonly Mask[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.every((mask, i) => mask.id === b[i]!.id && mask.invert === b[i]!.invert && mask.parts === b[i]!.parts)) return true;
  const shape = (list: readonly Mask[]) => JSON.stringify(list.map((mask) => [mask.id, mask.invert === true, mask.parts]));
  return shape(a) === shape(b);
}

function shrinkSmooth(pixels: Pixels, side: number): Pixels {
  const { width, height } = fitInside(pixels.width, pixels.height, side);
  if (width === pixels.width) return pixels;
  const from = makeCanvas(pixels.width, pixels.height);
  from.ctx!.putImageData(new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height), 0, 0);
  const { ctx } = drawScaled(from.canvas, width, height);
  return { data: ctx.getImageData(0, 0, width, height).data, width, height, channels: 4 };
}

function crop(pixels: Pixels, region: Region): Pixels {
  const ch = pixels.channels;
  const data = new Uint8ClampedArray(region.width * region.height * ch);
  for (let y = 0; y < region.height; y += 1) {
    const from = ((region.top + y) * pixels.width + region.left) * ch;
    data.set(pixels.data.subarray(from, from + region.width * ch), y * region.width * ch);
  }
  return { data, width: region.width, height: region.height, channels: ch };
}

async function thumbUrl(pixels: Pixels, longSide: number): Promise<string | null> {
  const from = makeCanvas(pixels.width, pixels.height);
  from.ctx!.putImageData(toImageData(pixels), 0, 0);
  const { width, height } = fitInside(pixels.width, pixels.height, longSide);
  return canvasToJpegUrl(drawScaled(from.canvas, width, height).canvas);
}

export class PreviewEngine {
  private mode: "gl" | "cpu" = "gl";
  private source: Pixels | null = null;
  private file: CropSize = { width: 1, height: 1 };
  private scale = 1;
  private coarse: CoarseLayers | null = null;
  private fine: FineLayers | null = null;
  private layersDone: () => void = () => {};
  private readonly layersReady: Promise<void>;
  private renderer: GlRenderer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private view: PreviewView = { edit: NEUTRAL, masks: [], showMask: null, frame: null, before: false };
  private frameRequest = 0;
  private jobs: Jobs | null = null;
  private alive = true;
  private histogramAt = 0;
  private histogramTimer = 0;
  private histogramBusy = false;
  private cpuFrame: Pixels | null = null;
  private cpuBusy = false;
  private cpuPending = false;
  private cpuId = 0;
  private readonly cpuWaiting = new Map<number, (pixels: Pixels | null) => void>();
  private readonly areas: Record<string, AreaMaskImage> = {};
  private readonly areasLoading = new Set<string>();
  private maskShapes: readonly Mask[] = [];
  private maskWeights: { ids: string[]; textures: Float32Array[] } | null = null;
  private maskId = 0;
  private maskBusy = false;
  private maskDirty = false;

  constructor(private readonly listener: PreviewListener) {
    this.layersReady = new Promise((resolve) => (this.layersDone = resolve));
  }

  async load(src: string, file: CropSize, phone: boolean) {
    this.file = file;
    const gl = hasWebGl2();
    const side = gl ? Math.min(gl.maxTexture, phone ? WORKING_SIDE.phone : WORKING_SIDE.desktop) : WORKING_SIDE.cpu;
    this.mode = gl ? "gl" : "cpu";
    try {
      const source = await decodeCopy(src, side);
      if (!this.alive) return;
      this.setSource(source);
      this.listener.state("ready");
      this.requestDraw();
    } catch {
      if (this.alive) this.listener.state("failed");
    }
  }

  private setSource(source: Pixels) {
    this.source = source;
    this.scale = Math.min(1, Math.max(source.width, source.height) / Math.max(this.file.width, this.file.height));
    this.jobs?.close();
    this.jobs = startJobs((reply) => this.onReply(reply));
    const copy = new Uint8ClampedArray(source.data);
    const message = { source: { ...source, data: copy }, scale: this.scale };
    this.jobs.post(this.mode === "gl" ? { type: "layers", ...message } : { type: "source", ...message }, [copy.buffer]);
    if (Object.keys(this.areas).length) this.jobs.post({ type: "areas", areas: { ...this.areas } });
    if (this.mode === "cpu") this.layersDone();
    this.maskWeights = null;
    this.maskBusy = false;
    this.requestMasks();
  }

  private onReply(reply: JobReply) {
    if (!this.alive) return;
    if (reply.type === "coarse") {
      this.coarse = reply.coarse;
      this.renderer?.setLayers({ coarse: reply.coarse });
      this.requestDraw();
    } else if (reply.type === "fine") {
      this.fine = reply.fine;
      this.renderer?.setLayers({ fine: reply.fine });
      this.layersDone();
      this.requestDraw();
    } else if (reply.type === "masks") {
      if (reply.id !== this.maskId) return;
      this.maskBusy = false;
      this.maskWeights = { ids: reply.ids, textures: reply.textures };
      if (this.renderer && !this.renderer.lost) this.renderer.setMasks(reply.ids, reply.textures);
      if (this.maskDirty) this.requestMasks();
      this.requestDraw();
    } else if (reply.type === "frame" || reply.type === "error") {
      const done = reply.id === undefined ? undefined : this.cpuWaiting.get(reply.id);
      if (reply.id !== undefined) this.cpuWaiting.delete(reply.id);
      done?.(reply.type === "frame" ? reply.pixels : null);
      if (reply.type === "error" && reply.id === undefined) this.layersDone();
    }
  }

  setCanvas(canvas: HTMLCanvasElement | null) {
    if (canvas === this.canvas) return;
    this.canvas = canvas;
    if (canvas) {
      canvas.addEventListener("webglcontextlost", (event) => event.preventDefault());
      canvas.addEventListener("webglcontextrestored", () => {
        if (this.renderer?.canvas === canvas) this.renderer = null;
        this.requestDraw();
      });
    }
    this.requestDraw();
  }

  update(view: PreviewView) {
    this.view = view;
    if (!sameShapes(view.masks, this.maskShapes)) {
      this.maskShapes = view.masks;
      this.requestMasks();
    }
    this.requestDraw();
  }

  setMaskUrls(urls: Readonly<Record<string, string>>) {
    for (const [id, url] of Object.entries(urls)) {
      if (this.areas[id] || this.areasLoading.has(id)) continue;
      this.areasLoading.add(id);
      decodeAreaMask(url)
        .then((image) => {
          if (!this.alive) return;
          this.areas[id] = image;
          this.jobs?.post({ type: "areas", areas: { [id]: image } });
          if (this.maskShapes.some((mask) => mask.parts.some((part) => part.kind === "ai" && part.maskId === id))) {
            this.requestMasks(true);
            this.requestDraw();
          }
        })
        .catch(() => {})
        .finally(() => this.areasLoading.delete(id));
    }
  }

  private requestMasks(force = false) {
    if (this.mode !== "gl" || !this.jobs || !this.source) return;
    if (force) this.maskDirty = true;
    if (!this.maskShapes.length) {
      this.maskId += 1;
      this.maskBusy = this.maskDirty = false;
      if (this.maskWeights?.ids.length) {
        this.maskWeights = { ids: [], textures: [] };
        if (this.renderer && !this.renderer.lost) this.renderer.setMasks([], []);
      }
      return;
    }
    if (this.maskBusy) { this.maskDirty = true; return; }
    this.maskBusy = true;
    this.maskDirty = false;
    this.jobs.post({ type: "masks", id: ++this.maskId, masks: [...this.maskShapes] });
  }

  private masksFor(edit: CompiledEdit): Mask[] {
    const shapes = this.view.masks;
    return shapes.length === edit.masks.length && shapes.every((mask, i) => mask.id === edit.masks[i]!.id) ? [...shapes] : [];
  }

  private region(frame: CropFrame | null): Region {
    const source = this.source!;
    if (!frame) return { left: 0, top: 0, width: source.width, height: source.height };
    const sx = source.width / this.file.width, sy = source.height / this.file.height;
    const left = Math.min(source.width - 1, Math.max(0, Math.floor(frame.left * sx)));
    const top = Math.min(source.height - 1, Math.max(0, Math.floor(frame.top * sy)));
    const right = Math.min(source.width, Math.ceil((frame.left + frame.width) * sx));
    const bottom = Math.min(source.height, Math.ceil((frame.top + frame.height) * sy));
    return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
  }

  private requestDraw() {
    if (!this.frameRequest && this.alive) this.frameRequest = requestAnimationFrame(() => { this.frameRequest = 0; this.draw(); });
  }

  private ensureRenderer(): GlRenderer | null {
    const { canvas, source } = this;
    if (!canvas || !source) return null;
    if (this.renderer?.canvas === canvas) return this.renderer.lost ? null : this.renderer;
    this.renderer?.dispose();
    this.renderer = GlRenderer.create(canvas);
    if (!this.renderer) return null;
    try {
      this.renderer.setSource(source);
      this.renderer.setLayers({ ...(this.coarse ? { coarse: this.coarse } : {}), fine: this.fine });
      if (this.maskWeights) this.renderer.setMasks(this.maskWeights.ids, this.maskWeights.textures);
    } catch { this.renderer.dispose(); this.renderer = null; }
    return this.renderer;
  }

  private shown(): CompiledEdit { return this.view.before ? NEUTRAL : this.view.edit; }

  private draw() {
    if (!this.source || !this.canvas) return;
    if (this.mode !== "gl") return this.drawCpu();
    const renderer = this.ensureRenderer();
    if (!renderer) { if (!this.renderer) this.switchToCpu(); return; }
    renderer.draw(this.shown(), this.region(this.view.frame), this.view.before ? null : this.view.showMask);
    this.scheduleHistogram();
  }

  private switchToCpu() {
    this.mode = "cpu";
    this.renderer = null;
    this.setSource(shrinkSmooth(this.source!, WORKING_SIDE.cpu));
    this.cpuFrame = null;
    if (!this.canvas?.getContext("2d")) this.listener.replaceCanvas();
    this.requestDraw();
  }

  private scheduleHistogram() {
    if (this.histogramTimer) return;
    const wait = Math.max(0, this.histogramAt + HISTOGRAM_EVERY - performance.now());
    this.histogramTimer = window.setTimeout(() => { this.histogramTimer = 0; void this.updateHistogram(); }, wait);
  }

  private async updateHistogram() {
    const renderer = this.renderer;
    if (!this.alive || !renderer || renderer.lost || !this.source) return;
    if (this.histogramBusy) return this.scheduleHistogram();
    this.histogramBusy = true;
    this.histogramAt = performance.now();
    try {
      const region = this.region(this.view.frame);
      const { width, height } = fitInside(region.width, region.height, HISTOGRAM_SIDE);
      const data = await renderer.readLater(this.shown(), region, width, height);
      if (this.alive) this.listener.histogram(histogramOf({ data, width, height, channels: 4 }));
    } catch { /* ignore lost context */ }
    finally { this.histogramBusy = false; }
  }

  private cpuRender(edit: CompiledEdit, frame: Region): Promise<Pixels | null> {
    const id = ++this.cpuId;
    return new Promise((resolve) => {
      this.cpuWaiting.set(id, resolve);
      this.jobs!.post({ type: "render", id, edit, masks: this.masksFor(edit), frame });
    });
  }

  private putFrame(pixels: Pixels) {
    const canvas = this.canvas;
    if (!canvas) return;
    if (canvas.width !== pixels.width) canvas.width = pixels.width;
    if (canvas.height !== pixels.height) canvas.height = pixels.height;
    canvas.getContext("2d")?.putImageData(toImageData(pixels), 0, 0);
  }

  private drawCpu() {
    const region = this.region(this.view.frame);
    if (this.view.before) return this.putFrame(crop(this.source!, region));
    if (this.cpuFrame && this.cpuFrame.width === region.width && this.cpuFrame.height === region.height) this.putFrame(this.cpuFrame);
    if (this.cpuBusy) { this.cpuPending = true; return; }
    this.cpuBusy = true;
    const view = this.view;
    void this.cpuRender(view.edit, region).then((pixels) => {
      this.cpuBusy = false;
      if (!this.alive) return;
      if (pixels) {
        this.cpuFrame = pixels;
        if (!this.view.before) this.putFrame(pixels);
        this.listener.histogram(histogramOf(shrinkNearest(pixels, HISTOGRAM_SIDE)));
      }
      if (this.cpuPending || this.view !== view) { this.cpuPending = false; this.requestDraw(); }
    });
  }

  sample(frame: CropFrame | null): Pixels | null { return this.source ? crop(this.source, this.region(frame)) : null; }

  async renderThumb(edit: CompiledEdit, longSide: number): Promise<string | null> {
    await this.layersReady;
    if (!this.alive || !this.source) return null;
    const region = this.region(this.view.frame);
    if (this.mode === "cpu") {
      const pixels = await this.cpuRender(edit, region);
      return pixels && this.alive ? thumbUrl(pixels, longSide) : null;
    }
    const renderer = this.ensureRenderer();
    if (!renderer) return null;
    const { width, height } = fitInside(region.width, region.height, longSide * 4);
    return thumbUrl({ data: renderer.read(edit, region, width, height), width, height, channels: 4 }, longSide * 2);
  }

  dispose() {
    this.alive = false;
    cancelAnimationFrame(this.frameRequest);
    clearTimeout(this.histogramTimer);
    this.jobs?.close();
    this.renderer?.dispose();
    this.renderer = null;
    for (const done of this.cpuWaiting.values()) done(null);
    this.cpuWaiting.clear();
    this.layersDone();
  }
}
