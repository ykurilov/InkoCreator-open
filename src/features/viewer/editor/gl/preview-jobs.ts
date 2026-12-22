import type { CompiledEdit, EditNeeds } from "@shared/photo-edit/compile";
import { coarseLayersOf, fineLayersOf, layerRadii, type CoarseLayers, type FineLayers, type Region } from "@shared/photo-edit/layers";
import { maskPlanes, maskWeightsOf, prepareMasks, type PreparedMask, type PreparedMasks } from "@shared/photo-edit/masks";
import { renderImage } from "@shared/photo-edit/pixel";
import type { AreaMaskImage, Pixels } from "@shared/photo-edit/pixels";
import type { Mask } from "@shared/photo-edit/recipe";

export const ALL_NEEDS: EditNeeds = { linear: true, tone: true, haze: true, clarity: true, texture: true, sharp: true, nr: true, chromaNr: true };
export const MASKS_PER_TEXTURE = 4;

export type PreviewLayers = { coarse: CoarseLayers; fine: FineLayers | null };
export type JobRequest =
  | { type: "layers"; source: Pixels; scale: number }
  | { type: "source"; source: Pixels; scale: number }
  | { type: "areas"; areas: Record<string, AreaMaskImage> }
  | { type: "masks"; id: number; masks: Mask[] }
  | { type: "render"; id: number; edit: CompiledEdit; masks: Mask[]; frame: Region };
export type JobReply =
  | { type: "coarse"; coarse: CoarseLayers }
  | { type: "fine"; fine: FineLayers }
  | { type: "masks"; id: number; ids: string[]; textures: Float32Array[] }
  | { type: "frame"; id: number; pixels: Pixels }
  | { type: "error"; id?: number; message: string };

export const coarseLayers = (source: Pixels): CoarseLayers => coarseLayersOf(source, ALL_NEEDS);
export const fineLayers = (source: Pixels, scale: number): FineLayers =>
  fineLayersOf(source, { left: 0, top: 0, width: source.width, height: source.height }, ALL_NEEDS, layerRadii(Math.max(source.width, source.height), scale));
export const previewLayers = (source: Pixels, scale: number): PreviewLayers => ({ coarse: coarseLayers(source), fine: fineLayers(source, scale) });

export function jobRunner(reply: (message: JobReply, transfer?: Transferable[]) => void) {
  let picture: { source: Pixels; scale: number; coarse: CoarseLayers | null } | null = null;
  const masks = maskStore();
  return (request: JobRequest) => {
    try {
      if (request.type === "layers") {
        picture = { source: request.source, scale: request.scale, coarse: null };
        masks.reset(request.source);
        const coarse = coarseLayers(request.source);
        reply({ type: "coarse", coarse }, buffersOf(coarse));
        const fine = fineLayers(request.source, request.scale);
        reply({ type: "fine", fine }, buffersOf(fine));
      } else if (request.type === "source") {
        picture = { source: request.source, scale: request.scale, coarse: coarseLayers(request.source) };
        masks.reset(request.source);
      } else if (request.type === "areas") {
        masks.addAreas(request.areas);
      } else if (!picture) {
        if (request.type !== "masks") reply({ type: "error", id: request.id, message: "нет картинки" });
      } else if (request.type === "masks") {
        const textures = masks.textures(request.masks);
        reply({ type: "masks", id: request.id, ids: request.masks.map((mask) => mask.id), textures }, textures.map((t) => t.buffer as ArrayBuffer));
      } else {
        const { source, scale } = picture;
        const coarse = (picture.coarse ??= coarseLayers(source));
        const maskWeights = request.masks.length ? maskWeightsOf(masks.prepared(request.masks), source, request.frame) : undefined;
        const pixels = renderImage(source, request.edit, { frame: request.frame, scale, coarse, ...(maskWeights ? { maskWeights } : {}) });
        reply({ type: "frame", id: request.id, pixels }, [pixels.data.buffer as ArrayBuffer]);
      }
    } catch (error) {
      if (request.type === "masks") reply({ type: "masks", id: request.id, ids: [], textures: [] });
      else reply({ type: "error", id: request.type === "render" ? request.id : undefined, message: String(error) });
    }
  };
}

export function maskStore() {
  let source: Pixels | null = null;
  const areas = new Map<string, AreaMaskImage>();
  type Entry = { prepared: PreparedMask; plane: Float32Array | null };
  let entries = new Map<string, Entry>();
  const keyOf = (mask: Mask) =>
    JSON.stringify([mask.invert === true, mask.parts, mask.parts.map((part) => (part.kind === "ai" ? areas.has(part.maskId) : true))]);
  const use = (list: Mask[]): Entry[] => {
    const keep = new Map<string, Entry>();
    const out = list.map((mask) => {
      const key = keyOf(mask);
      const found = keep.get(key) ?? entries.get(key) ?? { prepared: prepareMasks([{ ...mask, local: {} }], source!, Object.fromEntries(areas)).masks[0]!, plane: null };
      keep.set(key, found);
      return found;
    });
    entries = keep;
    return out;
  };
  return {
    reset(next: Pixels) { source = next; entries = new Map(); },
    addAreas(next: Record<string, AreaMaskImage>) { for (const [id, image] of Object.entries(next)) areas.set(id, image); },
    prepared: (list: Mask[]): PreparedMasks => ({ width: source!.width, height: source!.height, masks: use(list).map((entry) => entry.prepared) }),
    textures(list: Mask[]): Float32Array[] {
      const { width, height } = source!;
      const n = width * height;
      const planes = use(list).map((entry) => (entry.plane ??= maskPlanes({ width, height, masks: [entry.prepared] }, source!)));
      const textures: Float32Array[] = [];
      for (let t = 0; t * MASKS_PER_TEXTURE < planes.length; t += 1) {
        const rgba = new Float32Array(n * 4);
        for (let k = 0; k < MASKS_PER_TEXTURE; k += 1) {
          const plane = planes[t * MASKS_PER_TEXTURE + k];
          if (plane) for (let i = 0; i < n; i += 1) rgba[i * 4 + k] = plane[i]!;
        }
        textures.push(rgba);
      }
      return textures;
    },
  };
}

function buffersOf(layers: object): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const walk = (value: unknown) => {
    if (ArrayBuffer.isView(value)) out.add(value.buffer as ArrayBuffer);
    else if (value && typeof value === "object") for (const inner of Object.values(value)) walk(inner);
  };
  walk(layers);
  return [...out];
}
