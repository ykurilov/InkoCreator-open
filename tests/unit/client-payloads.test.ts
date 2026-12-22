import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { apiErrorSchema } from "@shared/api/common";
import { feedItemSchema, feedTabSchema } from "@shared/api/feed";
import { referenceSchema } from "@shared/api/references";
import { isFeedItem, isFeedTab, isReference, readApiError } from "@shared/api/payloads";

// Браузер проверяет ответы сервера лёгкими проверками без zod (zod — 15 КБ сжатого кода в первом куске).
// Проверки должны совпадать со схемами сервера на тех же данных.

const item = {
  id: "0192f0a0-0000-7000-8000-000000000001",
  generationId: "0192f0a0-0000-7000-8000-000000000002",
  status: "ready",
  kind: "image",
  width: 1024,
  height: 768,
  thumbhash: "abc",
  thumbUrl: "/files/t",
  previewUrl: null,
  isFavorite: false,
  modelId: "gpt-image-2.5-flare",
  prompt: "яблоко",
  failure: null,
  createdAt: "2026-10-31T10:00:00.000Z",
};
const videoItem = {
  ...item,
  kind: "video",
  width: 1080,
  height: 1920,
  durationMs: 5040,
  hasAudio: true,
  clipUrl: "/files/c",
  videoUrl: "/files/v",
  lastFrameReady: true,
};
const reference = { id: "0192f0a0-0000-7000-8000-000000000003", kind: "image", thumbUrl: null, width: 10, height: 10, durationMs: null, bytes: null, source: "upload" };
const clip = { ...reference, kind: "video", durationMs: 4000, bytes: 2_000_000 };

describe("лёгкие проверки ответов в браузере", () => {
  it("ошибка API: как apiErrorSchema", () => {
    const samples: unknown[] = [
      { error: "invalid", message: "Плохо" },
      { error: "invalid", message: "Плохо", issues: [{ path: "a", message: "b" }], extra: 1 },
      { error: "invalid" },
      { message: "x" },
      null,
      "text",
      { error: 1, message: "x" },
    ];
    for (const sample of samples) {
      const parsed = apiErrorSchema.safeParse(sample);
      expect(readApiError(sample)).toEqual(parsed.success ? parsed.data : null);
    }
  });

  it("вкладка ленты: как feedTabSchema", () => {
    for (const value of ["all", "images", "favorites", "videos", "", null, 1]) {
      expect(isFeedTab(value)).toBe(feedTabSchema.safeParse(value).success);
    }
  });

  it("карточка ленты: как feedItemSchema на целых и испорченных карточках", () => {
    const broken: unknown[] = [
      null,
      {},
      { ...item, status: "done" },
      { ...item, width: "1024" },
      { ...item, id: undefined },
      { ...item, failure: "нет" },
      { ...item, thumbUrl: 5 },
    ];
    expect(isFeedItem(item)).toBe(true);
    expect(isFeedItem({ ...item, status: "failed", failure: { code: "x", message: "y" } })).toBe(true);
    for (const sample of broken) expect(isFeedItem(sample)).toBe(feedItemSchema.safeParse(sample).success);
  });

  it("карточка видео: как feedItemSchema, без durationMs отклоняется", () => {
    const { durationMs: _dropped, ...withoutDuration } = videoItem;
    const samples: unknown[] = [
      videoItem,
      { ...videoItem, status: "pending", durationMs: 5000, hasAudio: null, clipUrl: null, videoUrl: null, lastFrameReady: false },
      withoutDuration,
      { ...videoItem, durationMs: null },
      { ...videoItem, durationMs: "5040" },
      { ...videoItem, hasAudio: "yes" },
      { ...videoItem, clipUrl: 5 },
      { ...videoItem, videoUrl: undefined },
      { ...videoItem, lastFrameReady: undefined },
      { ...videoItem, lastFrameReady: null },
      { ...videoItem, fileExpired: true, videoExpiresAt: null, videoUrl: null, clipUrl: null },
      { ...videoItem, fileExpired: "yes" },
      { ...videoItem, videoExpiresAt: 123 },
      { ...videoItem, kind: "audio" },
    ];
    expect(isFeedItem(videoItem)).toBe(true);
    expect(isFeedItem(withoutDuration)).toBe(false);
    for (const sample of samples) expect(isFeedItem(sample)).toBe(feedItemSchema.safeParse(sample).success);
  });

  it("референс: как referenceSchema", () => {
    for (const sample of [reference, { ...reference, source: "result" }, { ...reference, source: "video_frame" }, { ...reference, source: "web" }, { ...reference, id: 1 }, clip, { ...clip, kind: "gif" }, { ...clip, durationMs: 1.5 }, null]) {
      expect(isReference(sample)).toBe(referenceSchema.safeParse(sample).success);
    }
    // Аудио: без миниатюры и размеров, с длиной и весом.
    const voice = { ...clip, kind: "audio", thumbUrl: null, width: 0, height: 0, durationMs: 3000, bytes: 48_000 };
    expect(isReference(voice)).toBe(true);
    expect(referenceSchema.safeParse(voice).success).toBe(true);
  });

  it("файл проверок не тянет zod", () => {
    const source = readFileSync(new URL("../../shared/api/payloads.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["']zod/);
  });
});
