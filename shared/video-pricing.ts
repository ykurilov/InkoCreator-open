// Цена видео: одна функция для браузера и сервера.
import { studioCreditsOf } from "./price-calc.ts";
import type { VideoModel } from "./video-types.ts";

export type VideoPriceInput = {
  resolution: string;
  duration: number;
  sound?: boolean;
  count: number;
};

export function videoPriceOf(model: VideoModel, input: VideoPriceInput, markup: number): { perVariant: number; total: number } {
  const sound = input.sound ?? (model.sound.kind === "toggle" ? model.sound.default : false);
  const forResolution = model.rates.filter((r) => r.resolution === input.resolution);
  const rate = forResolution.find((c) => c.sound === sound) ?? forResolution.find((c) => c.sound === null);
  if (!rate) throw new Error(`Нет ставки: ${model.id} ${input.resolution}${sound ? " со звуком" : ""}`);
  const elCredits = rate.creditsPerSecond * input.duration;
  const perVariant = studioCreditsOf(elCredits, markup);
  return { perVariant, total: perVariant * input.count };
}

function shortHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

export type VideoPricing = { markup: number; version: string };

export const videoPriceVersion = (markup: number, models: VideoModel[]): string =>
  `video-${shortHash(JSON.stringify(["credits-1to1", markup, models.map((m) => [m.id, m.rates])]))}`;
