import { describe, expect, it } from "vitest";
import { videoModelById } from "@shared/video-models";
import type { VideoModel } from "@shared/video-types";
import { lowestVideoPrice, videoModelOptions } from "@/features/prompt-bar/video-options";

describe("video-options: безопасный рендер при неполных видеоставках (Audit10 F5)", () => {
  const pricing = { markup: 1, version: "test" };

  it("lowestVideoPrice и videoModelOptions не падают, если в ставках есть только один режим звука", () => {
    const base = videoModelById("veo-3.1-fast")!;
    const soundOnly: VideoModel = {
      ...base,
      rates: base.rates.filter((r) => r.sound === true),
    };
    expect(soundOnly.rates.length).toBeGreaterThan(0);

    const lowest = lowestVideoPrice(soundOnly, pricing);
    expect(lowest).not.toBeNull();
    expect(lowest!.price).toBeGreaterThan(0);

    const options = videoModelOptions([soundOnly], pricing);
    expect(options).toHaveLength(1);
    expect(options[0]!.value).toBe(soundOnly.id);
    expect(options[0]!.meta).toBeDefined();
  });

  it("lowestVideoPrice возвращает null и videoModelOptions не падает при полностью пустых ставках", () => {
    const base = videoModelById("veo-3.1-fast")!;
    const noRates: VideoModel = { ...base, rates: [] };

    expect(lowestVideoPrice(noRates, pricing)).toBeNull();
    const options = videoModelOptions([noRates], pricing);
    expect(options).toHaveLength(1);
    expect(options[0]!.value).toBe(noRates.id);
    expect(options[0]!.meta).toBeUndefined();
  });
});
