// Каталог моделей картинок: типы и лёгкие функции без данных — их берёт первый кусок клиента.
import type { PriceTable } from "./price-calc.ts";

export type ModelId =
  | "gpt-image-2.6-sunburst" | "gpt-image-2.6-flare" | "gpt-image-2.5-sunburst" | "gpt-image-2.5-flare" | "gpt-image-2"
  | "nano-banana-3" | "nano-banana-2.1" | "nano-banana-pro" | "nano-banana-2" | "nano-banana-2-lite" | "nano-banana"
  | "seedream-5.5" | "seedream-5.0-pro" | "bytedance-seedream-5-lite" | "bytedance-seedream-4.5" | "bytedance-seedream-4"
  | "ideogram-4.6" | "ideogram-4.5"
  | "flux-3-image" | "flux-2-pro" | "flux-1-kontext"
  | "recraft-v4.1" | "recraft-v4.1-flash" | "recraft-v4.1-pro-vector" | "recraft-v4"
  | "krea-3" | "krea-2-large" | "krea-2-medium" | "muse-image-2" | "runway-gen4-image" | "wan-2.5-preview-image";

export type Quality = "low" | "medium" | "high" | "max";
export type Resolution = "720p" | "1080p" | "1K" | "2K" | "3K" | "4K";

export const ASPECT_ORDER = [
  "1:1", "4:5", "5:4", "3:4", "4:3", "2:3", "3:2", "9:16", "16:9", "1:2", "2:1",
  "21:9", "1:4", "4:1", "1:8", "8:1",
] as const;
export type Aspect = (typeof ASPECT_ORDER)[number];
export const AUTO_ASPECT = "auto";
export const aspectLabel = (aspect: string) => (aspect === AUTO_ASPECT ? "Авто" : aspect);
export type Size = { width: number; height: number };

export type CatalogModel = {
  id: ModelId;
  name: string;
  note: string;
  qualities: { id: Quality; label: string; resolutions?: Resolution[] }[];
  resolutions: Resolution[];
  aspects: Aspect[];
  sizes: Partial<Record<Resolution, Partial<Record<Aspect, Size>>>>;
  auto: { withoutReferences: Resolution[]; withReferences: Resolution[] } | null;
  maxReferences: number;
  maxCount: number;
  transparency?: true;
};

export type PublicModel = CatalogModel;
export type ParamsIssue = { path: string; message: string };

export type GenerationParamsInput = {
  modelId: string;
  quality?: string;
  background?: string;
  resolution: string;
  aspect: string;
  count: number;
  referenceCount: number;
};

export type PublicCatalog = {
  priceVersion: string;
  markup: number;
  creditScale?: number;
  creditCurrency?: "RUB" | "USD" | "EUR" | null;
  models: PublicModel[];
  priceTable: PriceTable;
};

export const autoResolutions = (model: Pick<PublicModel, "auto">, referenceCount: number): Resolution[] =>
  !model.auto ? [] : referenceCount > 0 ? model.auto.withReferences : model.auto.withoutReferences;

export function nearestAspect(aspects: readonly string[], wanted: string): string {
  const ratio = (aspect: string) => {
    const [w, h] = aspect.split(":").map(Number);
    return w! > 0 && h! > 0 ? Math.log(w! / h!) : Number.NaN;
  };
  const target = ratio(wanted);
  if (Number.isNaN(target)) return aspects[0]!;
  return aspects.reduce((best, aspect) => (Math.abs(ratio(aspect) - target) < Math.abs(ratio(best) - target) ? aspect : best));
}

export function aspectChoices(model: Pick<PublicModel, "auto" | "aspects">, resolution: string, referenceCount: number): string[] {
  return (autoResolutions(model, referenceCount) as string[]).includes(resolution) ? [AUTO_ASPECT, ...model.aspects] : [...model.aspects];
}

export function qualityResolutions(model: Pick<PublicModel, "qualities" | "resolutions">, quality: string | undefined): Resolution[] {
  const limited = model.qualities.find((q) => q.id === quality)?.resolutions;
  return model.resolutions.filter((r) => !limited || limited.includes(r));
}

export function qualityResolutionIssue(model: Pick<PublicModel, "qualities" | "resolutions">, quality: string | undefined, resolution: string): string | null {
  const limited = model.qualities.find((q) => q.id === quality);
  return !limited?.resolutions || (limited.resolutions as string[]).includes(resolution)
    ? null
    : `Качество «${limited.label}» — только при ${limited.resolutions.join(" и ")}`;
}

export function fitQualityResolution(
  model: Pick<PublicModel, "qualities" | "resolutions">,
  settings: { quality: string | undefined; resolution: string },
  keep: "quality" | "resolution",
): { quality: string | undefined; resolution: string } {
  if (qualityResolutionIssue(model, settings.quality, settings.resolution) === null) return settings;
  if (keep === "quality") {
    const allowed = qualityResolutions(model, settings.quality) as string[];
    const below = model.resolutions.filter((r) => allowed.includes(r) && model.resolutions.indexOf(r) <= model.resolutions.indexOf(settings.resolution as Resolution));
    return { quality: settings.quality, resolution: below.at(-1) ?? allowed[0]! };
  }
  const fits = model.qualities.filter((q) => qualityResolutionIssue(model, q.id, settings.resolution) === null).map((q) => q.id as string);
  return { quality: fits.includes("medium") ? "medium" : fits[0], resolution: settings.resolution };
}

type SizeRows = Partial<Record<Aspect, [number, number][]>>;

export function sizeTable(resolutions: Resolution[], rows: SizeRows): CatalogModel["sizes"] {
  const sizes: CatalogModel["sizes"] = {};
  const put = (aspect: Aspect, pairs: [number, number][], swap: boolean) =>
    resolutions.forEach((resolution, i) => {
      const [width, height] = pairs[i]!;
      (sizes[resolution] ??= {})[aspect] = swap ? { width: height, height: width } : { width, height };
    });
  for (const [aspect, pairs] of Object.entries(rows) as [Aspect, [number, number][]][]) {
    put(aspect, pairs, false);
    const [w, h] = aspect.split(":");
    const mirror = `${h}:${w}` as Aspect;
    if (Number(w) < Number(h) && (ASPECT_ORDER as readonly string[]).includes(mirror)) put(mirror, pairs, true);
  }
  for (const r of resolutions) {
    sizes[r] = Object.fromEntries(ASPECT_ORDER.filter((a) => sizes[r]![a]).map((a) => [a, sizes[r]![a]!]));
  }
  return sizes;
}
