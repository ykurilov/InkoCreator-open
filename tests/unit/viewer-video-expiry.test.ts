import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VideoFeedItem } from "@shared/api/feed";
import { feedKeys } from "@/features/feed/cache";
import { viewerKeys } from "@/features/viewer/queries";
import { isVideoExpiredByTime, refreshIfVideoExpired } from "@/features/viewer/video-expiry";

function makeVideo(overrides: Partial<VideoFeedItem> = {}): VideoFeedItem {
  return {
    id: "00000000-0000-7000-8000-000000000010",
    generationId: "00000000-0000-7000-8000-000000000011",
    status: "ready",
    kind: "video",
    width: 1280,
    height: 720,
    thumbhash: null,
    thumbUrl: "/files/thumb.jpg",
    previewUrl: "/files/preview.jpg",
    clipUrl: "/files/clip.mp4",
    videoUrl: "/files/video.mp4",
    lastFrameReady: false,
    videoExpiresAt: "2026-12-25T10:00:00.000Z",
    fileExpired: false,
    durationMs: 5000,
    hasAudio: true,
    isFavorite: false,
    modelId: "kling-3",
    prompt: "кот на пляже",
    failure: null,
    createdAt: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isVideoExpiredByTime", () => {
  it("возвращает true, когда срок хранения уже наступил", () => {
    const now = Date.parse("2026-12-25T10:00:00.000Z");
    expect(isVideoExpiredByTime("2026-12-25T10:00:00.000Z", now)).toBe(true);
    expect(isVideoExpiredByTime("2026-12-24T10:00:00.000Z", now)).toBe(true);
    expect(isVideoExpiredByTime("2026-12-26T10:00:00.000Z", now)).toBe(false);
    expect(isVideoExpiredByTime(null, now)).toBe(false);
    expect(isVideoExpiredByTime(undefined, now)).toBe(false);
  });
});

describe("refreshIfVideoExpired", () => {
  it("если videoExpiresAt уже наступил — сразу инвалидирует кэш работы и ленты без лишнего HEAD", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const video = makeVideo({ videoExpiresAt: "2026-12-20T10:00:00.000Z" });
    const refreshed = await refreshIfVideoExpired(client, video, { nowMs: Date.parse("2026-12-21T10:00:00.000Z") });

    expect(refreshed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: viewerKeys.result(video.id) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.root });
  });

  it("если срок по часам клиента ещё не наступил, но сервер вернул 410 — инвалидирует кэш работы и ленты", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const fetchMock = vi.fn(async () => new Response(null, { status: 410 }));
    vi.stubGlobal("fetch", fetchMock);

    const video = makeVideo({ videoExpiresAt: "2026-12-30T10:00:00.000Z" });
    const refreshed = await refreshIfVideoExpired(client, video, { nowMs: Date.parse("2026-12-21T10:00:00.000Z") });

    expect(refreshed).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/results/${video.id}/download`,
      expect.objectContaining({ method: "HEAD", credentials: "include" }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: viewerKeys.result(video.id) });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: feedKeys.root });
  });

  it("при обычной ошибке воспроизведения (сервер ответил 200 или сеть упала) кэш не трогает", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));

    const video = makeVideo({ videoExpiresAt: "2026-12-30T10:00:00.000Z" });
    expect(await refreshIfVideoExpired(client, video, { nowMs: Date.parse("2026-12-21T10:00:00.000Z") })).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await refreshIfVideoExpired(client, video, { nowMs: Date.parse("2026-12-21T10:00:00.000Z") })).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
