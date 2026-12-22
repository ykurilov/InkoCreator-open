import { describe, expect, it } from "vitest";
import { videoTaskSize } from "@server/generation/video-task";
import { planVideo, type PlanInput } from "@shared/video-plan";
import { videoModelById, videoPricing } from "@shared/video-models";

// FLUX 3 Video и FLUX 3 Max Video в каталоге ElevenLabs MCP: план, размеры и параметры.

const flux = videoModelById("flux-3-video")!;
const fluxMax = videoModelById("flux-3-max-video")!;
const plan = (input: Partial<PlanInput>, model = flux) => planVideo(model, { frames: {}, references: [], count: 1, ...input }, videoPricing(1));

describe("FLUX 3 Video: план и задача", () => {
  it("первый кадр в 1080p: ближайшая пропорция и положительная цена", () => {
    const planned = plan({ frames: { first: { id: "a", width: 1920, height: 1080 } }, resolution: "1080p", duration: 6 });
    expect(planned.mode.id).toBe("first-frame");
    expect(planned.chosen).toMatchObject({ resolution: "1080p", aspect: "16:9", duration: 6, sound: "on" });
    expect(planned.size).toEqual({ width: 1920, height: 1080 });
    expect(planned.price.total).toBeGreaterThan(0);
  });

  it("videoTaskSize передаёт выбранное разрешение модели", () => {
    expect(videoTaskSize(flux, { resolution: "1080p" }, { frames: 1, videos: 0 })).toEqual({ resolution: "1080p" });
    expect(videoTaskSize(fluxMax, { resolution: "720p" }, { frames: 0, videos: 0 })).toEqual({ resolution: "720p" });
  });

  it("правка ролика: режим reference-videos, звук опциональный", () => {
    const planned = plan({
      references: [{ id: "v1", kind: "video", width: 1280, height: 720, durationMs: 8000, bytes: 1 }],
      resolution: "720p",
      aspect: "16:9",
      duration: 8,
      sound: false,
    });
    expect(planned.issues).toEqual([]);
    expect(planned.mode.id).toBe("reference-videos");
    expect(planned.chosen.sound).toBe("off");
    expect(planned.size).toEqual({ width: 1280, height: 720 });
  });

  it("FLUX 3 Max Video не принимает видео-референсы, но поддерживает первый и последний кадры", () => {
    const planned = plan(
      {
        frames: { first: { id: "f1", width: 1280, height: 720 }, last: { id: "f2", width: 1280, height: 720 } },
        references: [{ id: "v1", kind: "video", width: 1280, height: 720, durationMs: 5000, bytes: 1 }],
        resolution: "720p",
        duration: 10,
      },
      fluxMax,
    );
    expect(planned.mode.id).toBe("first-last-frames");
    expect(planned.dropped).toEqual([{ what: "reference", id: "v1", reason: "no_video_references" }]);
  });
});
