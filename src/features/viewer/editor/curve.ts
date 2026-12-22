import type { CurvePoint } from "@shared/photo-edit/recipe";
import { CURVE_MAX_POINTS } from "@shared/photo-edit/controls";

export const STRAIGHT: CurvePoint[] = [[0, 0], [255, 255]];

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function addPoint(points: CurvePoint[], x: number, y: number): { points: CurvePoint[]; index: number } {
  const px = clamp(Math.round(x), 1, 254);
  const near = points.findIndex(([at]) => Math.abs(at - px) < 2);
  if (near >= 0 || points.length >= CURVE_MAX_POINTS) return { points, index: near };
  const next = [...points, [px, clamp(Math.round(y), 0, 255)] as CurvePoint].sort((a, b) => a[0] - b[0]);
  return { points: next, index: next.findIndex(([at]) => at === px) };
}

export function movePoint(points: CurvePoint[], index: number, x: number, y: number): CurvePoint[] {
  const px = index === 0 ? 0 : index === points.length - 1 ? 255 : clamp(Math.round(x), points[index - 1]![0] + 1, points[index + 1]![0] - 1);
  return points.map((point, at) => (at === index ? [px, clamp(Math.round(y), 0, 255)] : point));
}

export const removePoint = (points: CurvePoint[], index: number): CurvePoint[] =>
  index <= 0 || index >= points.length - 1 ? points : points.filter((_, at) => at !== index);

export function curveLine(points: CurvePoint[], samples: number): number[] {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const n = points.length;
  const slopes = Array.from({ length: n - 1 }, (_, i) => (ys[i + 1]! - ys[i]!) / Math.max(1e-6, xs[i + 1]! - xs[i]!));
  const tangents = xs.map((_, i) => (i === 0 ? slopes[0]! : i === n - 1 ? slopes[n - 2]! : slopes[i - 1]! * slopes[i]! <= 0 ? 0 : (slopes[i - 1]! + slopes[i]!) / 2));
  for (let i = 0; i < n - 1; i++) {
    if (slopes[i] === 0) {
      tangents[i] = tangents[i + 1] = 0;
      continue;
    }
    const a = tangents[i]! / slopes[i]!;
    const b = tangents[i + 1]! / slopes[i]!;
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      tangents[i] = t * a * slopes[i]!;
      tangents[i + 1] = t * b * slopes[i]!;
    }
  }
  return Array.from({ length: samples }, (_, s) => {
    const x = (s / (samples - 1)) * 255;
    if (x <= xs[0]!) return clamp(ys[0]!, 0, 255);
    if (x >= xs[n - 1]!) return clamp(ys[n - 1]!, 0, 255);
    let i = 0;
    while (x > xs[i + 1]!) i++;
    const h = xs[i + 1]! - xs[i]!;
    const t = (x - xs[i]!) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return clamp((2 * t3 - 3 * t2 + 1) * ys[i]! + (t3 - 2 * t2 + t) * h * tangents[i]! + (-2 * t3 + 3 * t2) * ys[i + 1]! + (t3 - t2) * h * tangents[i + 1]!, 0, 255);
  });
}
