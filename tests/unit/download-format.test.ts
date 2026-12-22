import { describe, expect, it } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import { downloadUrl } from "@/features/viewer/actions";
import { fixedFormatOf, formatChoiceOf, parseDownloadFormat } from "@/features/viewer/download-format";
import { photoFileUrl } from "@/features/viewer/save-to-photos";

// Скачать картинку PNG как есть или лёгким JPEG. Выбор есть только там, где он что-то даёт: у PNG.

const image = (patch: Record<string, unknown> = {}) =>
  ({
    id: "r1",
    generationId: "g1",
    status: "ready",
    width: 1024,
    height: 1024,
    thumbhash: null,
    thumbUrl: null,
    previewUrl: null,
    isFavorite: false,
    modelId: "m",
    prompt: "p",
    failure: null,
    createdAt: "2026-12-17T00:00:00.000Z",
    kind: "image",
    originalFormat: "png",
    ...patch,
  }) as FeedItem;

describe("выбор формата скачивания", () => {
  it("готовая картинка PNG — выбор PNG или JPEG; с прозрачным фоном — с пометкой", () => {
    expect(formatChoiceOf(image())).toEqual({ original: "PNG", transparent: false });
    expect(formatChoiceOf(image({ transparent: true }))).toEqual({ original: "PNG", transparent: true });
  });

  it("JPEG, WEBP, SVG, GIF, видео, неготовая работа и старая карточка без формата — без выбора", () => {
    for (const originalFormat of ["jpeg", "webp", "svg", "gif"]) expect(formatChoiceOf(image({ originalFormat })), originalFormat).toBeNull();
    expect(formatChoiceOf(image({ status: "pending" }))).toBeNull();
    expect(formatChoiceOf(image({ originalFormat: undefined }))).toBeNull();
    expect(formatChoiceOf(image({ kind: "video", originalFormat: undefined }))).toBeNull();
  });

  it("картинка не в PNG: на кнопке имя её формата; PNG, видео, неготовая и без формата — без него", () => {
    for (const originalFormat of ["jpeg", "webp", "svg", "gif"]) expect(fixedFormatOf(image({ originalFormat }))).toBe(originalFormat.toUpperCase());
    expect(fixedFormatOf(image({ originalFormat: "webp" }), true)).toBe("PNG");
    expect(fixedFormatOf(image({ originalFormat: "svg" }), true)).toBe("PNG");
    expect(fixedFormatOf(image({ originalFormat: "jpeg" }), true)).toBe("JPEG");
    expect(fixedFormatOf(image({ originalFormat: "gif" }), true)).toBe("GIF");
    expect(fixedFormatOf(image())).toBeNull();
    expect(fixedFormatOf(image({ originalFormat: "jpeg", status: "pending" }))).toBeNull();
    expect(fixedFormatOf(image({ originalFormat: undefined }))).toBeNull();
    expect(fixedFormatOf(image({ kind: "video", originalFormat: undefined }))).toBeNull();
  });

  it("запомненный выбор: только jpeg или оригинал; мусор — оригинал", () => {
    expect(parseDownloadFormat("jpeg")).toBe("jpeg");
    expect(parseDownloadFormat("original")).toBe("original");
    expect(parseDownloadFormat(null)).toBe("original");
    expect(parseDownloadFormat("tiff")).toBe("original");
  });

  it("ссылки: оригинал — как прежде, JPEG — с ?format=jpeg, и для «Фото» тоже", () => {
    expect(downloadUrl("r1")).toBe("/api/results/r1/download");
    expect(downloadUrl("r1", "original")).toBe("/api/results/r1/download");
    expect(downloadUrl("r1", "jpeg")).toBe("/api/results/r1/download?format=jpeg");
    expect(photoFileUrl("r1", "jpeg")).toBe("/api/results/r1/download?for=photos&format=jpeg");
    expect(photoFileUrl("r1")).toBe("/api/results/r1/download?for=photos");
  });
});
