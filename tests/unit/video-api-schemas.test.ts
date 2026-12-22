import { describe, expect, it } from "vitest";
import { feedItemSchema, feedTabSchema } from "@shared/api/feed";
import {
  generationDetailsSchema,
  launchRequestSchema,
  MAX_PROMPT_LENGTH,
  videoLaunchRequestSchema,
} from "@shared/api/generations";
import { fromResultRequestSchema, referenceSchema } from "@shared/api/references";

// Тело запуска, детали генерации, карточка ленты и референсы с видео (contracts/http-api.md, этап 2).

const uuid = (n: number) => `0192f0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;

const imageBody = {
  clientId: uuid(1),
  prompt: "яблоко",
  modelId: "gpt-image-2.5-flare",
  quality: "low",
  resolution: "1K",
  aspect: "1:1",
  count: 2,
  expectedPrice: 12,
};

const videoBody = {
  kind: "video",
  clientId: uuid(1),
  prompt: "волна накатывает на берег",
  modelId: "kling-4.0",
  duration: 5,
  resolution: "1080p",
  aspect: "9:16",
  sound: true,
  count: 1,
  expectedPrice: 790,
};

describe("запуск: тело как объединение по kind", () => {
  it("без kind — картинка, как у старых клиентов", () => {
    const parsed = launchRequestSchema.parse(imageBody);
    expect(parsed).toMatchObject({ kind: "image", modelId: "gpt-image-2.5-flare", referenceIds: [] });
    expect(launchRequestSchema.parse({ ...imageBody, kind: "image" }).kind).toBe("image");
  });

  it("kind: video разбирается как видео", () => {
    const parsed = launchRequestSchema.parse(videoBody);
    expect(parsed).toMatchObject({ kind: "video", duration: 5, resolution: "1080p", aspect: "9:16", count: 1 });
    expect(parsed.kind === "video" && parsed.referenceIds).toEqual([]);
  });

  it("неизвестный kind отклоняется", () => {
    expect(launchRequestSchema.safeParse({ ...imageBody, kind: "audio" }).success).toBe(false);
  });

  it("видео требует duration, resolution, aspect, count и expectedPrice", () => {
    for (const field of ["duration", "resolution", "aspect", "count", "expectedPrice"]) {
      const { [field]: _dropped, ...rest } = videoBody as Record<string, unknown>;
      expect(videoLaunchRequestSchema.safeParse(rest).success, `без ${field}`).toBe(false);
    }
  });

  it("видео: число вариантов 1..4, длительность — положительное целое", () => {
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, count: 0 }).success).toBe(false);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, count: 5 }).success).toBe(false);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, count: 4 }).success).toBe(true);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, duration: 0 }).success).toBe(false);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, duration: 2.5 }).success).toBe(false);
  });

  it("звук необязателен: у моделей без выбора звука поле игнорируется", () => {
    const { sound: _sound, ...withoutSound } = videoBody;
    expect(videoLaunchRequestSchema.safeParse(withoutSound).success).toBe(true);
  });

  it("последний кадр без первого — ошибка", () => {
    const withLast = { ...videoBody, lastFrameId: uuid(3) };
    const result = videoLaunchRequestSchema.safeParse(withLast);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("lastFrameId");
    expect(videoLaunchRequestSchema.safeParse({ ...withLast, firstFrameId: uuid(2) }).success).toBe(true);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, firstFrameId: uuid(2) }).success).toBe(true);
  });

  it("кадры и референсы — только uuid", () => {
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, firstFrameId: "не-uuid" }).success).toBe(false);
    expect(videoLaunchRequestSchema.safeParse({ ...videoBody, referenceIds: ["x"] }).success).toBe(false);
  });

  it("запрос: до 32000 символов после обрезки пробелов; у картинки пустой нельзя, у видео — решает planVideo", () => {
    expect(launchRequestSchema.safeParse({ ...imageBody, prompt: "   " }).success).toBe(false);
    expect(launchRequestSchema.safeParse({ ...imageBody, prompt: "" }).success).toBe(false);
    // Пустой запрос видео допустим при первом кадре (plan.promptRequired); проверяет сервер при запуске.
    expect(launchRequestSchema.parse({ ...videoBody, prompt: "   " }).prompt).toBe("");
    for (const body of [videoBody, imageBody]) {
      expect(launchRequestSchema.safeParse({ ...body, prompt: "а".repeat(MAX_PROMPT_LENGTH + 1) }).success).toBe(false);
      const padded = launchRequestSchema.parse({ ...body, prompt: `  ${"а".repeat(MAX_PROMPT_LENGTH)}  ` });
      expect(padded.prompt).toHaveLength(MAX_PROMPT_LENGTH);
    }
  });
});

const imageItem = {
  id: uuid(10),
  generationId: uuid(11),
  status: "ready",
  kind: "image",
  width: 1024,
  height: 768,
  thumbhash: null,
  thumbUrl: "/files/t",
  previewUrl: "/files/p",
  isFavorite: false,
  modelId: "gpt-image-2.5-flare",
  prompt: "яблоко",
  failure: null,
  createdAt: "2026-10-31T10:00:00.000Z",
};

const videoItem = {
  ...imageItem,
  kind: "video",
  width: 1080,
  height: 1920,
  modelId: "kling-4.0",
  durationMs: 5040,
  hasAudio: true,
  clipUrl: "/files/c",
  videoUrl: "/files/v",
  lastFrameReady: true,
};

describe("карточка ленты и вкладки", () => {
  it("карточка картинки не меняется, видео несёт свои поля", () => {
    expect(feedItemSchema.safeParse(imageItem).success).toBe(true);
    expect(feedItemSchema.parse(videoItem)).toMatchObject({ kind: "video", durationMs: 5040, lastFrameReady: true });
  });

  it("«в работе»: у видео длительность из запроса, звук и ссылки пока пустые", () => {
    const pending = { ...videoItem, status: "pending", hasAudio: null, clipUrl: null, videoUrl: null, lastFrameReady: false };
    expect(feedItemSchema.safeParse(pending).success).toBe(true);
  });

  it("просроченное видео: fileExpired и videoExpiresAt разбираются корректно", () => {
    const parsed = feedItemSchema.parse({ ...videoItem, clipUrl: null, videoUrl: null, fileExpired: true, videoExpiresAt: null });
    expect(parsed.kind === "video" && parsed.fileExpired).toBe(true);
    expect(parsed.kind === "video" && parsed.videoExpiresAt).toBeNull();
    const active = feedItemSchema.parse({ ...videoItem, fileExpired: false, videoExpiresAt: "2026-11-14T10:00:00.000Z" });
    expect(active.kind === "video" && active.videoExpiresAt).toBe("2026-11-14T10:00:00.000Z");
  });

  it("видео без durationMs отклоняется", () => {
    const { durationMs: _dropped, ...broken } = videoItem;
    expect(feedItemSchema.safeParse(broken).success).toBe(false);
    expect(feedItemSchema.safeParse({ ...videoItem, lastFrameReady: undefined }).success).toBe(false);
  });

  it("вкладка «Видео»", () => {
    expect(feedTabSchema.parse("videos")).toBe("videos");
  });
});

describe("детали генерации", () => {
  const base = {
    id: uuid(11),
    status: "completed",
    prompt: "волна",
    modelId: "kling-4.0",
    count: 1,
    priceTotal: 790,
    refunded: 0,
    createdAt: "2026-10-31T10:00:00.000Z",
    error: null,
    references: [],
    results: [videoItem],
  };

  it("видео: kind, params видео и кадры", () => {
    const parsed = generationDetailsSchema.parse({
      ...base,
      kind: "video",
      params: {
        kind: "video",
        mode: "first-last-frames",
        duration: 5,
        resolution: "1080p",
        aspect: "9:16",
        sound: "on",
        width: 1080,
        height: 1920,
      },
      frames: {
        first: { id: uuid(20), kind: "image", thumbUrl: "/files/f", source: "result", width: 1920, height: 1080, durationMs: null, bytes: null },
        last: { id: uuid(21), kind: "image", thumbUrl: null, source: "video_frame", width: 1080, height: 1920, durationMs: null, bytes: null },
      },
    });
    expect(parsed.frames?.last).toMatchObject({ source: "video_frame", width: 1080, height: 1920 });
  });

  it("картинка: params как раньше, кадров нет", () => {
    const parsed = generationDetailsSchema.parse({
      ...base,
      kind: "image",
      results: [imageItem],
      params: { quality: "low", resolution: "1K", aspect: "1:1" },
    });
    expect(parsed.frames).toBeUndefined();
  });
});

describe("референсы и кадры", () => {
  it("последний кадр видео — отдельный источник video_frame", () => {
    const reference = { id: uuid(30), kind: "image", thumbUrl: null, width: 1080, height: 1920, durationMs: null, bytes: null };
    expect(referenceSchema.safeParse({ ...reference, source: "video_frame" }).success).toBe(true);
    expect(referenceSchema.safeParse({ ...reference, source: "web" }).success).toBe(false);
  });

  it("референс-видео: kind video с длиной и весом", () => {
    const clip = { id: uuid(31), kind: "video", thumbUrl: "/files/t", width: 1280, height: 720, durationMs: 4000, bytes: 2_000_000, source: "upload" };
    expect(referenceSchema.parse(clip)).toMatchObject({ kind: "video", durationMs: 4000 });
    expect(referenceSchema.safeParse({ ...clip, kind: "gif" }).success).toBe(false);
  });

  it("from-result: frame — только «last»", () => {
    expect(fromResultRequestSchema.parse({ resultId: uuid(10) })).toEqual({ resultId: uuid(10) });
    expect(fromResultRequestSchema.parse({ resultId: uuid(10), frame: "last" }).frame).toBe("last");
    expect(fromResultRequestSchema.safeParse({ resultId: uuid(10), frame: "first" }).success).toBe(false);
  });
});
