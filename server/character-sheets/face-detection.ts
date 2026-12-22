// Поиск лица на фото (YuNet / onnxruntime на CPU).
import { fileURLToPath } from "node:url";
import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";

const MODEL_PATH = fileURLToPath(new URL("./models/face_detection_yunet_2023mar.onnx", import.meta.url));
const INPUT = 640;
const STRIDES = [8, 16, 32] as const;
const SCORE_THRESHOLD = 0.6;
const NMS_THRESHOLD = 0.3;

export type FaceBox = { x: number; y: number; width: number; height: number; noseX: number; score: number };

let loaded: Promise<{ ort: typeof import("onnxruntime-node"); session: InferenceSession }> | null = null;

function detector() {
  loaded ??= (async () => {
    process.env.ORT_DISABLE_TELEMETRY ??= "1";
    const ort = await import("onnxruntime-node");
    const session = await ort.InferenceSession.create(MODEL_PATH, { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: "sequential" });
    return { ort, session };
  })().catch((error: unknown) => { loaded = null; throw error; });
  return loaded;
}

const overlap = (a: FaceBox, b: FaceBox) => {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.width * a.height + b.width * b.height - inter);
};

export async function detectFaces(rgb: { data: Buffer; width: number; height: number }): Promise<FaceBox[]> {
  const scale = Math.min(INPUT / rgb.width, INPUT / rgb.height);
  const w = Math.max(1, Math.round(rgb.width * scale)), h = Math.max(1, Math.round(rgb.height * scale));
  const small = await sharp(rgb.data, { raw: { width: rgb.width, height: rgb.height, channels: 3 } })
    .resize(w, h, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer();

  const plane = INPUT * INPUT, input = new Float32Array(3 * plane);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const from = (y * w + x) * 3, to = y * INPUT + x;
      input[to] = small[from + 2]!;
      input[plane + to] = small[from + 1]!;
      input[2 * plane + to] = small[from]!;
    }
  }
  const { ort, session } = await detector();
  const out = await session.run({ input: new ort.Tensor("float32", input, [1, 3, INPUT, INPUT]) });

  const found: FaceBox[] = [];
  for (const stride of STRIDES) {
    const cls = out[`cls_${stride}`]!.data as Float32Array;
    const obj = out[`obj_${stride}`]!.data as Float32Array;
    const bbox = out[`bbox_${stride}`]!.data as Float32Array;
    const kps = out[`kps_${stride}`]!.data as Float32Array;
    const cols = INPUT / stride;
    for (let i = 0; i < cls.length; i += 1) {
      const score = Math.sqrt(Math.min(Math.max(cls[i]!, 0), 1) * Math.min(Math.max(obj[i]!, 0), 1));
      if (score < SCORE_THRESHOLD) continue;
      const cx = ((i % cols) + bbox[i * 4]!) * stride;
      const cy = (Math.floor(i / cols) + bbox[i * 4 + 1]!) * stride;
      const bw = Math.exp(bbox[i * 4 + 2]!) * stride;
      const bh = Math.exp(bbox[i * 4 + 3]!) * stride;
      const noseX = ((i % cols) + kps[i * 10 + 4]!) * stride;
      found.push({ x: (cx - bw / 2) / scale, y: (cy - bh / 2) / scale, width: bw / scale, height: bh / scale, noseX: noseX / scale, score });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const kept: FaceBox[] = [];
  for (const box of found) if (kept.every((other) => overlap(box, other) <= NMS_THRESHOLD)) kept.push(box);
  return kept.map((box) => {
    const x = Math.max(0, Math.round(box.x)), y = Math.max(0, Math.round(box.y));
    return { x, y, width: Math.min(rgb.width, Math.round(box.x + box.width)) - x, height: Math.min(rgb.height, Math.round(box.y + box.height)) - y, noseX: Math.round(box.noseX), score: Math.round(box.score * 1000) / 1000 };
  });
}

export async function mainFace(rgb: { data: Buffer; width: number; height: number }): Promise<FaceBox | null> {
  const faces = await detectFaces(rgb);
  return faces.reduce<FaceBox | null>((best, face) => (!best || face.width * face.height > best.width * best.height ? face : best), null);
}
