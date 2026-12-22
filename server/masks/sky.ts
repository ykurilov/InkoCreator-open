// «Небо» — локальная модель SkySeg (U²-Net) через onnxruntime на CPU.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import type { AreaMaskImage } from "@shared/photo-edit/pixels";
import { refineToGuide, resizeMask } from "./refine.ts";

export const SKY_MODEL_NAME = "local:skyseg-u2net-fp16";
export const SKY_MODEL_PATH = fileURLToPath(new URL("./models/skyseg_fp16.onnx", import.meta.url));
export const MASK_SIDE = 1024;
const INPUT = 320;
const MEAN = [0.485, 0.456, 0.406] as const;
const STD = [0.229, 0.224, 0.225] as const;
const IDLE_RELEASE_MS = 3 * 60_000;

export class SkyModelError extends Error {}
export type SkyOptions = { modelPath?: string; threads?: number; refine?: boolean };

type Loaded = { ort: typeof import("onnxruntime-node"); session: InferenceSession };
const sessions = new Map<string, Promise<Loaded>>();
const idleTimers = new Map<string, NodeJS.Timeout>();

function releaseLater(key: string) {
  clearTimeout(idleTimers.get(key));
  const timer = setTimeout(() => {
    idleTimers.delete(key);
    const loaded = sessions.get(key);
    sessions.delete(key);
    void loaded?.then(({ session }) => session.release()).catch(() => {});
  }, IDLE_RELEASE_MS);
  timer.unref();
  idleTimers.set(key, timer);
}

function sessionFor(modelPath: string, threads: number): Promise<Loaded> {
  const key = `${modelPath}#${threads}`;
  releaseLater(key);
  let loaded = sessions.get(key);
  if (!loaded) {
    loaded = (async () => {
      if (!existsSync(modelPath)) throw new SkyModelError(`Нет файла модели неба: ${modelPath}`);
      process.env.ORT_DISABLE_TELEMETRY ??= "1";
      const ort = await import("onnxruntime-node");
      const session = await ort.InferenceSession.create(modelPath, {
        intraOpNumThreads: threads, interOpNumThreads: 1, executionMode: "sequential",
        enableCpuMemArena: false, enableMemPattern: false, graphOptimizationLevel: "basic",
      });
      return { ort, session };
    })();
    loaded.catch(() => sessions.delete(key));
    sessions.set(key, loaded);
  }
  return loaded;
}

export async function maskGuideOf(image: Buffer) {
  const { data, info } = await sharp(image, { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({ width: MASK_SIDE, height: MASK_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#000000" })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height, channels: 3 as const };
}

export type MaskGuide = Awaited<ReturnType<typeof maskGuideOf>>;

export async function segmentSkyOnGuide(guide: MaskGuide, options: SkyOptions = {}): Promise<AreaMaskImage> {
  const small = await sharp(Buffer.from(guide.data.buffer, guide.data.byteOffset, guide.data.length), { raw: { width: guide.width, height: guide.height, channels: 3 } })
    .resize(INPUT, INPUT, { fit: "fill" })
    .raw()
    .toBuffer();
  const plane = INPUT * INPUT, input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i += 1) {
    for (let c = 0; c < 3; c += 1) input[c * plane + i] = (small[i * 3 + c]! / 255 - MEAN[c]!) / STD[c]!;
  }
  const { ort, session } = await sessionFor(options.modelPath ?? SKY_MODEL_PATH, options.threads ?? 2);
  const out = await session.run({ [session.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, INPUT, INPUT]) });
  const map = out[session.outputNames[0]!]!.data as Float32Array;
  const coarse = Uint8Array.from(map.subarray(0, plane), (v) => Math.round(Math.min(Math.max(v, 0), 1) * 255));
  const mask = { data: coarse, width: INPUT, height: INPUT };
  return options.refine === false ? resizeMask(mask, guide.width, guide.height) : refineToGuide(mask, guide);
}
