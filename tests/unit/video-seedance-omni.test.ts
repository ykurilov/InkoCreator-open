import { describe, expect, it } from "vitest";
import { planVideo, type PlanInput } from "@shared/video-plan";
import { videoCatalog, videoModelById, videoPricing } from "@shared/video-models";
import { videoPriceOf } from "@shared/video-pricing";

// Seedance 2.0 / 2.0 Fast / 2.0 Mini / 2.5 и Gemini Omni Flash 1.1 / 1.2 в каталоге ElevenLabs MCP.

const model = (id: string) => videoModelById(id)!;
const credits = (id: string, input: { resolution: string; duration: number; sound?: boolean }) =>
  videoPriceOf(model(id), { count: 1, ...input }, 1).perVariant;

const NEW_MODELS = ["seedance-2.5", "seedance-2.0", "seedance-2.0-fast", "seedance-2.0-mini", "gemini-omni-flash-1.1", "gemini-omni-1.2-flash"];
const clip = (seconds: number) => ({ id: "clip", kind: "video" as const, width: 1280, height: 720, durationMs: seconds * 1000, bytes: 1_000_000 });
const plan = (id: string, input: Partial<PlanInput>) =>
  planVideo(model(id), { frames: {}, references: [], count: 1, ...input }, videoPricing(1));

describe("каталог: Seedance и Gemini Omni", () => {
  it("все модели в каталоге с режимами текста, картинок, кадров и видео-референсов", () => {
    const ids = videoCatalog.map((m) => m.id);
    const expected = ["text", "reference-images", "first-frame", "first-last-frames", "reference-videos", "reference-images+reference-videos"];
    for (const id of NEW_MODELS) {
      expect(ids).toContain(id);
      expect(model(id).modes.map((mode) => mode.id)).toEqual(expected);
      expect(model(id).limits.audios).toBeNull();
    }
  });

  it("Omni: звук всегда, разрешения — только те, у которых есть ставка", () => {
    for (const id of ["gemini-omni-flash-1.1", "gemini-omni-1.2-flash"]) {
      const omni = model(id);
      expect(omni.sound).toEqual({ kind: "always" });
      for (const resolution of omni.resolutions) expect(omni.rates.some((rate) => rate.resolution === resolution.id)).toBe(true);
    }
  });

  it("Seedance: звук на цену не влияет, 480p дешевле 720p", () => {
    const at = (sound: boolean) => videoPriceOf(model("seedance-2.5"), { resolution: "720p", duration: 5, sound, count: 1 }, 1).perVariant;
    expect(at(false)).toBe(at(true));
    expect(credits("seedance-2.5", { resolution: "480p", duration: 4 })).toBeLessThan(credits("seedance-2.5", { resolution: "720p", duration: 4 }));
    expect(credits("seedance-2.0-mini", { resolution: "480p", duration: 4 })).toBeLessThan(credits("seedance-2.0", { resolution: "480p", duration: 4 }));
  });

  it("Seedance: ролик меньше 409 600 пикселей — проблема min_side", () => {
    const small = { ...clip(3), width: 640, height: 360 };
    expect(plan("seedance-2.0-mini", { references: [small], duration: 4 }).issues).toEqual([{ what: "reference", id: "clip", rule: "min_side" }]);
    expect(plan("seedance-2.0-mini", { references: [clip(3)], duration: 4 }).issues).toEqual([]);
  });

  it("Seedance 2.0 4K с кадром: размер подбирается по ближайшей пропорции", () => {
    const first = { id: "f", width: 1280, height: 720 };
    const result = plan("seedance-2.0", { frames: { first }, resolution: "4K", duration: 4 });
    expect(result.chosen.resolution).toBe("4K");
    expect(result.chosen.aspect).toBe("16:9");
    expect(result.size).toEqual({ width: 3840, height: 2160 });
  });

  it("Omni: более высокое разрешение и большая длительность дороже", () => {
    expect(credits("gemini-omni-flash-1.1", { resolution: "360p", duration: 3 })).toBeGreaterThan(0);
    expect(credits("gemini-omni-flash-1.1", { resolution: "720p", duration: 5 })).toBeGreaterThan(credits("gemini-omni-flash-1.1", { resolution: "360p", duration: 5 }));
    expect(credits("gemini-omni-flash-1.1", { resolution: "1080p", duration: 8 })).toBeGreaterThan(credits("gemini-omni-flash-1.1", { resolution: "1080p", duration: 6 }));
  });
});
