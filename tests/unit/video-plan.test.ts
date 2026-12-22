import { describe, expect, it } from "vitest";
import { aspectForClip, durationForClip, planVideo } from "@shared/video-plan";
import { videoCatalog, videoModelById, videoPricing } from "@shared/video-models";
import { videoPriceOf } from "@shared/video-pricing";
import type { VideoModel } from "@shared/video-types";
import { videoPlanOf } from "@/features/prompt-bar/video-draft";
import { promptReferenceOf } from "@/features/references/uploads";

type Input = Parameters<typeof planVideo>[1];
const model = (id: string) => videoModelById(id)!;
const img = (id: string, width = 1920, height = 1080) => ({ id, width, height });
const plan = (id: string, input: Partial<Input> = {}, markup = 1) =>
  planVideo(model(id), { frames: {}, references: [], count: 1, ...input }, videoPricing(markup));
const refs = (count: number, prefix = "r") => Array.from({ length: count }, (_, i) => img(`${prefix}${i + 1}`));
const clip = (id: string, seconds = 4, width = 1280, height = 720, bytes = 2_000_000) => ({
  id,
  kind: "video" as const,
  width,
  height,
  durationMs: seconds * 1000,
  bytes,
});
const audio = (id: string, seconds = 6, bytes = 300_000) => ({ id, kind: "audio" as const, width: 0, height: 0, durationMs: seconds * 1000, bytes });

describe("каталог: 31 видеомодель ElevenLabs MCP", () => {
  it("содержит все 31 модель с уникальными id, флагманы в начале", () => {
    expect(videoCatalog).toHaveLength(31);
    expect(new Set(videoCatalog.map((m) => m.id)).size).toBe(31);
    expect(videoCatalog.slice(0, 4).map((m) => m.id)).toEqual([
      "seedance-2.6",
      "kling-4.5-preview",
      "kling-4.0",
      "seedance-2.5",
    ]);
  });
});

describe("planVideo: режим", () => {
  it("MiniMax H3: текст, референсы, первый кадр, два кадра", () => {
    expect(plan("minimax-h3").mode.id).toBe("text");
    expect(plan("minimax-h3", { references: refs(2) }).mode.id).toBe("reference-images");
    expect(plan("minimax-h3", { frames: { first: img("a") } }).mode.id).toBe("first-frame");
    expect(plan("minimax-h3", { frames: { first: img("a"), last: img("b") } }).mode.id).toBe("first-last-frames");
  });
});

describe("planVideo: последний кадр", () => {
  it("последний кадр без первого не уходит", () => {
    const result = plan("minimax-h3", { frames: { last: img("b") } });
    expect(result.send).toEqual({ references: [] });
    expect(result.mode.id).toBe("text");
    expect(result.dropped).toEqual([{ what: "last", id: "b", reason: "last_without_first" }]);
  });

  it("модель без последнего кадра: последний помечен no_last_frame, первый уходит", () => {
    const result = plan("wan-2.6", { frames: { first: img("a"), last: img("b") } });
    expect(result.send).toEqual({ first: "a", references: [] });
    expect(result.mode.id).toBe("first-frame");
    expect(result.dropped).toEqual([{ what: "last", id: "b", reason: "no_last_frame" }]);
  });
});

describe("planVideo: кадры и референсы", () => {
  it.each(["minimax-h3", "seedance-2.5", "veo-3.1-fast", "kling-4.0"])("%s: уходят кадры, референсы frames_without_references", (id) => {
    const result = plan(id, { frames: { first: img("a") }, references: refs(2) });
    expect(result.send).toEqual({ first: "a", references: [] });
    expect(result.mode.id).toBe("first-frame");
    expect(result.dropped).toEqual([
      { what: "reference", id: "r1", reason: "frames_without_references" },
      { what: "reference", id: "r2", reason: "frames_without_references" },
    ]);
  });

  it("Kling 4.0: только референсы — до 10", () => {
    const result = plan("kling-4.0", { references: refs(12) });
    expect(result.send.references).toHaveLength(10);
    expect(result.dropped.map((d) => [d.id, d.reason])).toEqual([
      ["r11", "over_limit"],
      ["r12", "over_limit"],
    ]);
  });

  it("Veo: референсов не больше трёх", () => {
    const result = plan("veo-3.1-fast", { references: refs(4) });
    expect(result.send.references).toEqual(["r1", "r2", "r3"]);
    expect(result.dropped).toEqual([{ what: "reference", id: "r4", reason: "over_limit" }]);
  });

  it("MiniMax H3: референсов не больше девяти", () => {
    expect(plan("minimax-h3", { references: refs(10) }).dropped).toEqual([{ what: "reference", id: "r10", reason: "over_limit" }]);
  });

  it("Kling 3.0 Pro не принимает референсы — no_references", () => {
    const result = plan("kling-3.0-pro", { references: refs(2) });
    expect(result.send.references).toEqual([]);
    expect(result.mode.id).toBe("text");
    expect(result.dropped).toEqual([
      { what: "reference", id: "r1", reason: "no_references" },
      { what: "reference", id: "r2", reason: "no_references" },
    ]);
  });
});

describe("planVideo: длительность", () => {
  it("по умолчанию 5 с, у Veo — ближайшая, при равенстве меньшая (4)", () => {
    for (const id of ["kling-4.0", "wan-2.6", "minimax-h3", "kling-3.0-pro"]) {
      expect(plan(id).chosen.duration).toBe(5);
    }
    expect(plan("veo-3.1-fast").chosen.duration).toBe(4);
  });

  it("недопустимая заменяется ближайшей: HappyWan 1 → 2, 50 → 45; MiniMax H3 2 → 5; Veo 7 → 6", () => {
    expect(plan("happywan", { duration: 1 }).chosen.duration).toBe(2);
    expect(plan("happywan", { duration: 50 }).chosen.duration).toBe(45);
    expect(plan("minimax-h3", { duration: 2 }).chosen.duration).toBe(5);
    expect(plan("veo-3.1-fast", { duration: 7 }).chosen.duration).toBe(6);
  });

  it("допустимая остаётся", () => {
    expect(plan("kling-4.0", { duration: 17 }).chosen.duration).toBe(17);
    expect(plan("veo-3.1-fast", { duration: 6 }).chosen.duration).toBe(6);
  });

  it("Veo с референсами — только 8 с, что бы ни выбрали", () => {
    const result = plan("veo-3.1-fast", { references: refs(2), duration: 4 });
    expect(result.chosen.duration).toBe(8);
    expect(result.options.durations).toEqual([8]);
  });

  it("Veo с кадрами — снова 4, 6, 8", () => {
    expect(plan("veo-3.1-fast", { frames: { first: img("a") } }).options.durations).toEqual([4, 6, 8]);
  });

  it("Veo: референсы отброшены кадром — правило 8 с не действует", () => {
    const result = plan("veo-3.1-fast", { frames: { first: img("a") }, references: refs(1), duration: 4 });
    expect(result.chosen.duration).toBe(4);
  });

  it("options.durations: диапазон у MiniMax H3", () => {
    expect(plan("minimax-h3").options.durations).toEqual({ min: 5, max: 15 });
  });
});

describe("planVideo: разрешение и пропорции", () => {
  it("варианты: разрешения модели и пропорции выбранного разрешения", () => {
    const result = plan("minimax-h3-max", { resolution: "768p" });
    expect(result.options.resolutions).toEqual(["480p", "768p"]);
    expect(result.options.aspects).toEqual(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
    expect(result.chosen.resolution).toBe("768p");
    expect(plan("veo-3.1-fast").options.aspects).toEqual(["16:9", "9:16"]);
  });

  it("неизвестное разрешение и пропорции заменяются первыми допустимыми", () => {
    const result = plan("wan-2.6", { resolution: "4K", aspect: "21:9" });
    expect(result.chosen.resolution).toBe("720p");
    expect(result.chosen.aspect).toBe("16:9");
  });

  it("без кадра пропорции — выбранные", () => {
    expect(plan("wan-2.6", { aspect: "9:16" }).chosen.aspect).toBe("9:16");
  });

  it("с первым кадром пропорции — ближайшие из каталога к пропорциям кадра", () => {
    expect(plan("wan-2.6", { frames: { first: img("a", 1080, 1920) }, aspect: "16:9" }).chosen.aspect).toBe("9:16");
    expect(plan("minimax-h3", { frames: { first: img("a", 1000, 1000) } }).chosen.aspect).toBe("1:1");
    expect(plan("veo-3.1-fast", { frames: { first: img("a", 1600, 1200) } }).chosen.aspect).toBe("16:9");
  });

  it("пропорции по первому кадру, а не по последнему", () => {
    const result = plan("seedance-2.5", { frames: { first: img("a", 1920, 1080), last: img("b", 1080, 1920) } });
    expect(result.chosen.aspect).toBe("16:9");
  });
});

describe("planVideo: size для запроса", () => {
  it("без кадров и с кадром — width/height из каталога", () => {
    expect(plan("minimax-h3", { resolution: "480p", aspect: "16:9" }).size).toEqual({ width: 854, height: 480 });
    expect(plan("veo-3.1-fast", { resolution: "1080p", aspect: "9:16" }).size).toEqual({ width: 1080, height: 1920 });
    expect(plan("kling-4.0", { frames: { first: img("a") }, resolution: "1080p" }).size).toEqual({ width: 1920, height: 1080 });
    expect(plan("veo-3.1-fast", { frames: { first: img("a") }, resolution: "4K" }).size).toEqual({ width: 3840, height: 2160 });
  });

  it("с референсами без кадров — тоже width/height, пропорции выбирает пользователь", () => {
    expect(plan("seedance-2.5", { references: refs(2), resolution: "720p", aspect: "9:16" }).size).toEqual({ width: 720, height: 1280 });
  });
});

describe("planVideo: проблемы с кадрами и референсами", () => {
  it("кадр меньше минимальной стороны", () => {
    const result = plan("minimax-h3", { frames: { first: img("a", 200, 200) } });
    expect(result.issues).toEqual([{ what: "first", id: "a", rule: "min_side" }]);
    expect(result.canLaunch).toBe(false);
  });

  it("кадр вне допустимых пропорций", () => {
    const result = plan("kling-4.0", { frames: { first: img("a", 3000, 1000) } });
    expect(result.issues).toEqual([{ what: "first", id: "a", rule: "ratio" }]);
    expect(result.canLaunch).toBe(false);
  });

  it("слишком большая сторона", () => {
    const result = plan("minimax-h3", { frames: { first: img("a", 6000, 4000) } });
    expect(result.issues).toEqual([{ what: "first", id: "a", rule: "too_large" }]);
  });

  it("мелкий референс называется reference", () => {
    const result = plan("kling-4.0", { references: [img("r1", 299, 299), img("r2")] });
    expect(result.issues).toEqual([{ what: "reference", id: "r1", rule: "min_side" }]);
  });

  it("то, что не уйдёт, запуску не мешает", () => {
    const result = plan("minimax-h3", { frames: { first: img("a") }, references: [img("r1", 10, 10)] });
    expect(result.issues).toEqual([]);
    expect(result.canLaunch).toBe(true);
  });

  it("всё в порядке — можно запускать", () => {
    expect(plan("wan-2.6", { frames: { first: img("a") } }).canLaunch).toBe(true);
  });

  it("слишком тяжёлая картинка (кадр или референс) помечается too_heavy и блокирует запуск", () => {
    const heavyBytes = 32 * 1024 * 1024; // > 30 МиБ у MiniMax, > 20 МиБ у Wan 2.6
    const firstHeavy = plan("wan-2.6", { frames: { first: { ...img("a"), bytes: heavyBytes } } });
    expect(firstHeavy.issues).toEqual([{ what: "first", id: "a", rule: "too_heavy" }]);
    expect(firstHeavy.canLaunch).toBe(false);

    const lastHeavy = plan("minimax-h3", { frames: { first: img("a"), last: { ...img("b"), bytes: heavyBytes } } });
    expect(lastHeavy.issues).toEqual([{ what: "last", id: "b", rule: "too_heavy" }]);

    const refHeavy = plan("minimax-h3", { references: [{ ...img("r1"), bytes: heavyBytes }] });
    expect(refHeavy.issues).toEqual([{ what: "reference", id: "r1", rule: "too_heavy" }]);
    expect(refHeavy.canLaunch).toBe(false);
  });

  it("клиентский videoPlanOf и promptReferenceOf пробрасывают bytes загруженных картинок в planVideo", () => {
    const ref = promptReferenceOf({
      id: "00000000-0000-7000-8000-000000000101",
      kind: "image",
      thumbUrl: "/t.webp",
      source: "upload",
      width: 1920,
      height: 1080,
      durationMs: null,
      bytes: 32 * 1024 * 1024,
    });
    expect(ref.bytes).toBe(32 * 1024 * 1024);
    const planned = videoPlanOf(
      { modelId: "minimax-h3", duration: 5, resolution: "480p", aspect: "16:9", sound: true, count: 1, references: [ref], frames: {} },
      { markup: 1, video: { priceVersion: "v", models: videoCatalog } },
    );
    expect(planned.issues).toEqual([{ what: "reference", id: ref.id, rule: "too_heavy" }]);
    expect(planned.canLaunch).toBe(false);
  });

  it("MiniMax H3: общий лимит 64 МиБ учитывает вес всех входов (картинки, видео, кадры, аудио)", () => {
    const mb = 1024 * 1024;
    const mixed = plan("minimax-h3", {
      references: [{ ...img("r1"), bytes: 25 * mb }, { ...img("r2"), bytes: 25 * mb }, clip("v1", 4, 1280, 720, 20 * mb)],
    });
    expect(mixed.send.references).toEqual(["r1", "r2"]);
    expect(mixed.dropped).toEqual([{ what: "reference", id: "v1", reason: "videos_too_heavy" }]);

    const imagesOnly = plan("minimax-h3", {
      references: [{ ...img("r1"), bytes: 25 * mb }, { ...img("r2"), bytes: 25 * mb }, { ...img("r3"), bytes: 25 * mb }],
    });
    expect(imagesOnly.send.references).toEqual(["r1", "r2"]);
    expect(imagesOnly.dropped).toEqual([{ what: "reference", id: "r3", reason: "videos_too_heavy" }]);

    const base = model("minimax-h3");
    const withAudioModel: VideoModel = {
      ...base,
      modes: [...base.modes, { id: "reference-images+reference-videos+reference-audios", frames: [], references: true, videos: true, audios: true }],
      limits: { ...base.limits, audios: { max: 3, durationMs: { min: 2000, max: 15000 }, maxBytes: 15 * mb } },
    };
    const withAudio = planVideo(
      withAudioModel,
      {
        frames: {},
        references: [{ ...img("r1"), bytes: 30 * mb }, clip("v1", 4, 1280, 720, 25 * mb), audio("a1", 4, 12 * mb)],
        count: 1,
      },
      videoPricing(1),
    );
    expect(withAudio.send.references).toEqual(["r1", "v1"]);
    expect(withAudio.dropped).toEqual([{ what: "reference", id: "a1", reason: "videos_too_heavy" }]);
  });

  it("сброшенные paired-входы (image_needs_video / video_needs_image) не занимают totalBytesCap и не отсекают аудио", () => {
    const mb = 1024 * 1024;
    const base = model("minimax-h3");
    const pairedWithAudio: VideoModel = {
      ...base,
      modes: [
        ...base.modes,
        { id: "reference-audios", frames: [], references: false, videos: false, audios: true },
        { id: "reference-images+reference-videos+reference-audios", frames: [], references: true, videos: true, audios: true },
      ],
      limits: {
        ...base.limits,
        image: { ...base.limits.image, maxBytes: 60 * mb },
        videos: { ...base.limits.videos!, paired: true, maxBytes: 60 * mb, totalBytes: 64 * mb },
        audios: { max: 3, durationMs: { min: 2000, max: 15000 }, maxBytes: 20 * mb },
      },
    };

    const dropImage = planVideo(
      pairedWithAudio,
      { frames: {}, references: [{ ...img("r1"), bytes: 55 * mb }, audio("a1", 5, 15 * mb)], count: 1 },
      videoPricing(1),
    );
    expect(dropImage.send.references).toEqual(["a1"]);
    expect(dropImage.dropped).toEqual([{ what: "reference", id: "r1", reason: "image_needs_video" }]);

    const dropVideo = planVideo(
      pairedWithAudio,
      { frames: {}, references: [clip("v1", 4, 1280, 720, 55 * mb), audio("a1", 5, 15 * mb)], count: 1 },
      videoPricing(1),
    );
    expect(dropVideo.send.references).toEqual(["a1"]);
    expect(dropVideo.dropped).toEqual([{ what: "reference", id: "v1", reason: "video_needs_image" }]);
  });

  it("Wan 2.6: аудио короче 1 с помечается too_short, сумма длин > 15 с отсекает лишние треки", () => {
    const wan26 = model("wan-2.6");
    const short = planVideo(wan26, { frames: {}, references: [audio("a1", 0.5)], count: 1 }, videoPricing(1));
    expect(short.issues).toEqual([{ what: "reference", id: "a1", rule: "too_short" }]);
    expect(short.canLaunch).toBe(false);

    const tooLongTotal = planVideo(
      wan26,
      { frames: {}, references: [audio("a1", 10), audio("a2", 8), audio("a3", 4)], count: 1 },
      videoPricing(1),
    );
    expect(tooLongTotal.send.references).toEqual(["a1", "a3"]);
    expect(tooLongTotal.dropped).toEqual([{ what: "reference", id: "a2", reason: "audios_too_long" }]);
  });
});

describe("planVideo: звук", () => {
  it("MiniMax H3 и Kling 4.0: звук всегда, переключателя нет", () => {
    for (const id of ["minimax-h3", "kling-4.0"]) {
      const result = plan(id, { sound: false });
      expect(result.chosen.sound).toBe("always");
      expect(result.options.soundToggle).toBe(false);
    }
  });

  it("переключатель: по умолчанию как в каталоге, выбор пользователя главнее", () => {
    expect(plan("veo-3.1-fast").chosen.sound).toBe("on");
    expect(plan("veo-3.1-fast", { sound: false }).chosen.sound).toBe("off");
    expect(plan("kling-3.0-pro").chosen.sound).toBe("on");
    expect(plan("kling-3.0-pro", { sound: false }).chosen.sound).toBe("off");
    expect(plan("kling-3.0-pro").options.soundToggle).toBe(true);
  });
});

describe("planVideo: обязателен ли запрос", () => {
  it("без первого кадра запрос обязателен, в том числе с референсами", () => {
    expect(plan("minimax-h3").promptRequired).toBe(true);
    expect(plan("kling-4.0", { references: refs(2) }).promptRequired).toBe(true);
  });

  it("с первым кадром запрос можно не писать", () => {
    expect(plan("wan-2.6", { frames: { first: img("a") } }).promptRequired).toBe(false);
    expect(plan("kling-4.0", { frames: { first: img("a"), last: img("b") } }).promptRequired).toBe(false);
  });

  it("последний кадр без первого не отменяет обязательность запроса", () => {
    expect(plan("minimax-h3", { frames: { last: img("b") } }).promptRequired).toBe(true);
  });
});

describe("planVideo: цена (EL × 0,1)", () => {
  it("MiniMax H3 480p 5 с: perVariant совпадает с videoPriceOf, total = perVariant × count", () => {
    const result = plan("minimax-h3", { resolution: "480p", duration: 5, count: 3 });
    const expected = videoPriceOf(model("minimax-h3"), { resolution: "480p", duration: 5, count: 3 }, 1);
    expect(result.price.perVariant).toBe(expected.perVariant);
    expect(result.price.total).toBe(expected.total);
    expect(result.price.version).toMatch(/^video-/);
  });

  it("звук влияет на цену Veo", () => {
    const on = plan("veo-3.1-fast", { resolution: "1080p", duration: 8, sound: true });
    const off = plan("veo-3.1-fast", { resolution: "1080p", duration: 8, sound: false });
    expect(on.price.perVariant).toBeGreaterThan(off.price.perVariant);
  });

  it("цена по выбранной, а не по запрошенной длительности (Veo с референсами — 8 с)", () => {
    const result = plan("veo-3.1-fast", { references: refs(1), resolution: "1080p", duration: 4, sound: false });
    const expected = videoPriceOf(model("veo-3.1-fast"), { resolution: "1080p", duration: 8, sound: false, count: 1 }, 1);
    expect(result.price.perVariant).toBe(expected.perVariant);
  });

  it("наценка из pricing увеличивает цену", () => {
    const base = plan("minimax-h3", { resolution: "480p", duration: 5 }, 1).price.perVariant;
    const marked = plan("minimax-h3", { resolution: "480p", duration: 5 }, 1.5).price.perVariant;
    expect(marked).toBeGreaterThan(base);
  });
});

describe("planVideo: референсы-видео", () => {
  it("MiniMax H3: видео уходит, режим reference-videos; вместе с картинкой — reference-images+reference-videos", () => {
    const only = plan("minimax-h3", { references: [clip("v1")] });
    expect(only.send.references).toEqual(["v1"]);
    expect(only.mode.id).toBe("reference-videos");
    const mixed = plan("minimax-h3", { references: [img("r1"), clip("v1")] });
    expect(mixed.send.references).toEqual(["r1", "v1"]);
    expect(mixed.mode.id).toBe("reference-images+reference-videos");
    expect(mixed.dropped).toEqual([]);
  });

  it("Veo не берёт видео — no_video_references, картинки уходят", () => {
    const result = plan("veo-3.1-fast", { references: [clip("v1"), img("r1")] });
    expect(result.send.references).toEqual(["r1"]);
    expect(result.dropped).toEqual([{ what: "reference", id: "v1", reason: "no_video_references" }]);
  });

  it("MiniMax H3: не больше трёх видео, лишние с конца — over_limit; картинки считаются отдельно", () => {
    const result = plan("minimax-h3", { references: [clip("v1", 2), clip("v2", 2), clip("v3", 2), clip("v4", 2), img("r1")] });
    expect(result.send.references).toEqual(["v1", "v2", "v3", "r1"]);
    expect(result.dropped).toEqual([{ what: "reference", id: "v4", reason: "over_limit" }]);
  });

  it("MiniMax H3: сумма длительностей не больше 15 с — videos_too_long", () => {
    const result = plan("minimax-h3", { references: [clip("v1", 10), clip("v2", 8), clip("v3", 4)] });
    expect(result.send.references).toEqual(["v1", "v3"]);
    expect(result.dropped).toEqual([{ what: "reference", id: "v2", reason: "videos_too_long" }]);
  });

  it("Wan 2.6: длительность нового видео плюс сумма роликов не больше 30 с", () => {
    const result = plan("wan-2.6", { references: [clip("v1", 10), clip("v2", 5)], duration: 15 });
    expect(result.send.references).toEqual(["v1", "v2"]);
    expect(plan("wan-2.6", { references: [clip("v1", 10), clip("v2", 6)], duration: 15 }).dropped).toEqual([
      { what: "reference", id: "v2", reason: "videos_too_long" },
    ]);
  });

  it("MiniMax H3 и Wan 2.6: с первым кадром видео не уходят — frames_without_references", () => {
    for (const id of ["minimax-h3", "wan-2.6"]) {
      const result = plan(id, { frames: { first: img("a") }, references: [clip("v1")] });
      expect(result.send.references).toEqual([]);
      expect(result.dropped).toEqual([{ what: "reference", id: "v1", reason: "frames_without_references" }]);
    }
  });

  it("проблемы ролика: короткий, длинный, мелкий, тяжёлый", () => {
    expect(plan("minimax-h3", { references: [clip("v1", 1)] }).issues).toEqual([{ what: "reference", id: "v1", rule: "too_short" }]);
    expect(plan("kling-4.0", { references: [clip("v1", 4, 640, 480)] }).issues).toEqual([{ what: "reference", id: "v1", rule: "min_side" }]);
    expect(plan("minimax-h3", { references: [clip("v1", 4, 1280, 720, 60_000_000)] }).issues).toEqual([
      { what: "reference", id: "v1", rule: "too_heavy" },
    ]);
    const long = plan("wan-2.6", { references: [clip("v1", 16)], duration: 5 });
    expect(long.issues).toEqual([{ what: "reference", id: "v1", rule: "too_long" }]);
    expect(long.canLaunch).toBe(false);
  });

  it("модели без аудио (в т. ч. Seedance 2.5) — аудио не уходит, цена прежняя", () => {
    const seedance = plan("seedance-2.5", { references: [audio("a1")] });
    expect(seedance.dropped).toEqual([{ what: "reference", id: "a1", reason: "no_audio_references" }]);
    expect(seedance.mode.id).toBe("text");
    expect(seedance.price.perVariant).toBe(plan("seedance-2.5").price.perVariant);
    expect(model("seedance-2.5").limits.audios).toBeNull();
    expect(model("seedance-2.5").modes.some((mode) => mode.audios)).toBe(false);
  });
});

describe("durationForClip: длительность нового видео под добавленный ролик", () => {
  it("округляет длину ролика и зажимает в пределы модели", () => {
    expect(durationForClip(model("flux-3-video"), 8_400)).toBe(8);
    expect(durationForClip(model("flux-3-video"), 8_600)).toBe(9);
    expect(durationForClip(model("flux-3-video"), 2_000)).toBe(5);
    expect(durationForClip(model("kling-4.0"), 12_300)).toBe(12);
    expect(durationForClip(model("minimax-h3"), 2_000)).toBe(5);
  });

  it("у модели со списком длительностей — ближайшая из списка", () => {
    const values = model("wan-2.6").duration;
    const result = durationForClip(model("wan-2.6"), 9_000);
    if ("values" in values) expect(values.values).toContain(result);
    else expect(result).toBe(9);
  });

  it("Wan 2.6: длина нового видео вместе со всеми роликами не выходит за 30 с", () => {
    expect(durationForClip(model("wan-2.6"), 10_000)).toBe(10);
    expect(durationForClip(model("wan-2.6"), 15_000, 10_000)).toBe(5);
  });

  it("без роликов-референсов — не меняет", () => {
    expect(durationForClip(model("veo-3.1-fast"), 6_000)).toBeNull();
    expect(durationForClip(model("kling-3.0-pro"), 6_000)).toBeNull();
  });
});

describe("aspectForClip: пропорции нового видео под добавленный ролик", () => {
  it("вертикальный, квадратный и широкий ролик — ближайшие пропорции из тех, что модель даёт в этом разрешении", () => {
    expect(aspectForClip(model("flux-3-video"), "720p", { width: 720, height: 1280 })).toBe("9:16");
    expect(aspectForClip(model("flux-3-video"), "1080p", { width: 1080, height: 1080 })).toBe("1:1");
    expect(aspectForClip(model("flux-3-video"), "720p", { width: 1440, height: 1080 })).toBe("4:3");
    expect(aspectForClip(model("kling-4.0"), "720p", { width: 1600, height: 1080 })).toBe("16:9");
    expect(aspectForClip(model("seedance-2.5"), "720p", { width: 2560, height: 1080 })).toBe("21:9");
  });

  it("разрешения нет у модели — по первому её разрешению", () => {
    expect(aspectForClip(model("kling-4.0"), "4K", { width: 720, height: 1280 })).toBe("9:16");
  });

  it("без роликов-референсов или без размеров ролика — не меняет", () => {
    expect(aspectForClip(model("veo-3.1-fast"), "720p", { width: 720, height: 1280 })).toBeNull();
    expect(aspectForClip(model("kling-3.0-pro"), "1080p", { width: 720, height: 1280 })).toBeNull();
    expect(aspectForClip(model("flux-3-video"), "720p", { width: 0, height: 0 })).toBeNull();
  });
});
