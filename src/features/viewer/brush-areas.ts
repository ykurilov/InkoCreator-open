import { maskAreaOf, type AiArea } from "@shared/photo-edit/controls";
import type { MaskArea } from "@shared/api/image-masks";
import type { BrushStroke, BrushZone } from "./brush-zones";
import { loadImage, makeCanvas } from "./editor/editor-shared";
import type { AreaState } from "./editor/masks/useAreaMasks";

export const BRUSH_AREAS: { kind: AiArea; caption: string }[] = [
  { kind: "sky", caption: "Нейросеть найдёт небо" },
];

export const MARK_LABELS: Record<BrushZone, { add: string; clear: string }> = {
  paint: { add: "Закрасить", clear: "Снять" },
  erase: { add: "Стереть", clear: "Вернуть" },
};

const TEXT: Record<AiArea, { busy: string; missing: string }> = {
  sky: { busy: "Ищу небо…", missing: "Неба на этой картинке не нашлось" },
};

export type BrushAreaStatus = { text: string; busy: boolean; retry: boolean };

export function brushAreaKinds(states: Record<MaskArea, AreaState>): AiArea[] {
  return BRUSH_AREAS.map(({ kind }) => kind).filter((kind) => {
    const state = states[maskAreaOf(kind)];
    return state.status !== "empty" && !(state.status === "error" && state.unavailable);
  });
}

export function brushAreaStatus(kind: AiArea, state: AreaState, mode: BrushZone = "paint"): BrushAreaStatus | null {
  if (state.status === "idle") return null;
  if (state.status === "loading") return { text: TEXT[kind].busy, busy: true, retry: false };
  if (state.status === "ready") {
    return {
      text: mode === "paint"
        ? "Готово. Лишнее — нажмите «Снять» и проведите по нему. Недостающее докрасьте"
        : "Готово. Лишнее — нажмите «Вернуть» и проведите по нему. Недостающее дотрите",
      busy: false,
      retry: false,
    };
  }
  if (state.status === "empty") {
    return { text: `${TEXT[kind].missing}. ${mode === "paint" ? "Закрасьте кистью, что изменить" : "Сотрите ластиком, что убрать"}`, busy: false, retry: false };
  }
  const hand = mode === "paint" ? "закрасьте кистью" : "сотрите ластиком";
  if (state.unavailable) return { text: `Это выделение сейчас недоступно. Пока ${hand} вручную`, busy: false, retry: false };
  return { text: state.text, busy: false, retry: state.retry };
}

export const areaPending = (pick: { applied: boolean; failed: boolean } | null, state: AreaState | null): boolean =>
  !!pick && !pick.applied && !pick.failed && (state?.status === "loading" || state?.status === "ready");

export function withAreaStroke(strokes: BrushStroke[], stroke: BrushStroke): BrushStroke[] {
  const last = strokes[strokes.length - 1];
  const same = !!last?.area && !!stroke.area && !last.spent && last.area.kind === stroke.area.kind && last.mode === stroke.mode && !!last.clear === !!stroke.clear;
  return same ? strokes : [...strokes, stroke];
}

export const areaStroke = (kind: AiArea, mode: BrushZone, alpha: CanvasImageSource, clear = false): BrushStroke => ({
  mode, size: 0, points: [], ...(clear ? { clear } : {}), area: { kind, alpha },
});

export function maskAlpha(gray: Uint8ClampedArray, invert: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i += 4) {
    out[i] = out[i + 1] = out[i + 2] = 255;
    out[i + 3] = invert ? 255 - gray[i]! : gray[i]!;
  }
  return out;
}

export async function loadAreaAlpha(url: string, invert: boolean): Promise<HTMLCanvasElement> {
  const image = await loadImage(url);
  const { canvas, ctx } = makeCanvas(image.naturalWidth, image.naturalHeight, true);
  if (!ctx) throw new Error("Холст недоступен");
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  pixels.data.set(maskAlpha(pixels.data, invert));
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}
