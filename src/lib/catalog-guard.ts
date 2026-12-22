import { qualityResolutions, type PublicCatalog, type PublicModel, type Resolution } from "@shared/catalog-core";
import { priceOf } from "@shared/price-calc";
import { planVideo } from "@shared/video-plan";
import type { VideoPricing } from "@shared/video-pricing";
import type { PublicVideoCatalog, VideoMode, VideoModel } from "@shared/video-types";

type StudioCatalog = PublicCatalog & { video?: PublicVideoCatalog };

export function guardCatalog<C extends StudioCatalog>(catalog: C): C {
  const models = catalog.models.flatMap((model) => pricedModel(model, catalog));
  const video = catalog.video ? guardVideo(catalog.video, catalog.markup) : undefined;
  return { ...catalog, models: models.length > 0 ? models : catalog.models, ...(video ? { video } : {}) };
}

function pricedModel(model: PublicModel, catalog: PublicCatalog): PublicModel[] {
  const priced = (quality: string | undefined, resolution: Resolution) =>
    model.aspects.some((aspect) => {
      try {
        priceOf({ model: model.id, quality, resolution, aspect, referenceCount: 0 }, catalog.markup, catalog.priceTable);
        return true;
      } catch {
        return false;
      }
    });
  if (model.qualities.length === 0) {
    const resolutions = model.resolutions.filter((r) => priced(undefined, r));
    return resolutions.length === 0 ? [] : [resolutions.length === model.resolutions.length ? model : { ...model, resolutions }];
  }
  const qualities = model.qualities.flatMap((quality) => {
    const allowed = qualityResolutions(model, quality.id);
    const withPrice = allowed.filter((r) => priced(quality.id, r));
    return withPrice.length === 0 ? [] : [withPrice.length === allowed.length ? quality : { ...quality, resolutions: withPrice }];
  });
  if (qualities.length === 0) return [];
  const resolutions = model.resolutions.filter((r) => qualities.some((q) => qualityResolutions({ ...model, qualities }, q.id).includes(r)));
  const unchanged = qualities.length === model.qualities.length && qualities.every((q, i) => q === model.qualities[i]);
  return [unchanged ? model : { ...model, qualities, resolutions }];
}

function hasPricedVideoPlan(model: VideoModel, pricing: VideoPricing): boolean {
  const sounds = model.sound.kind === "toggle" ? [model.sound.default, !model.sound.default] : [undefined];
  for (const r of model.resolutions) {
    if (r.sizes.length === 0) continue;
    for (const sound of sounds) {
      try {
        planVideo(model, { frames: {}, references: [], resolution: r.id, sound, count: 1 }, pricing);
        return true;
      } catch {
        // Пробуем следующую комбинацию разрешения и звука.
      }
    }
  }
  return false;
}

function guardVideo(video: PublicVideoCatalog, markup: number): PublicVideoCatalog {
  const pricing = { markup, version: video.priceVersion };
  const models = video.models.flatMap((model): VideoModel[] => {
    const modes: VideoMode[] = model.modes.map((m) => ({
      ...m,
      frames: Array.isArray(m.frames) ? m.frames : [],
      references: m.references === true,
      videos: m.videos === true,
      audios: m.audios === true,
    }));
    const unchanged = modes.every((a, i) => {
      const b = model.modes[i]!;
      return a.frames === b.frames && a.references === b.references && a.videos === b.videos && a.audios === b.audios;
    });
    const fixed = unchanged ? model : { ...model, modes };
    return hasPricedVideoPlan(fixed, pricing) ? [fixed] : [];
  });
  if (models.length === 0) return video.models.length === 0 ? video : { ...video, models: [] };
  return models.length === video.models.length && models.every((m, i) => m === video.models[i]) ? video : { ...video, models };
}
