import { describe, expect, it } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { canRepeatWork, repeatRefusal } from "@/features/viewer/repeat";

// «Повторить» в просмотре: у правки кистью его нет — повтор запустил бы генерацию с нуля, а не правку.

const work = (patch: Partial<Extract<FeedItem, { kind: "image" }>> = {}): FeedItem => ({
  id: "00000000-0000-4000-8000-000000000001",
  generationId: "00000000-0000-4000-8000-000000000002",
  status: "ready",
  width: 100,
  height: 100,
  thumbhash: null,
  thumbUrl: null,
  previewUrl: null,
  isFavorite: false,
  modelId: "gpt-image-2.6-sunburst",
  prompt: "кот",
  failure: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  kind: "image",
  ...patch,
});

const upscaleOf = (source: FeedItem) =>
  ({ upscale: { factor: 2, upscalerId: "up", sourceResultId: source.id, source } }) as unknown as GenerationDetails;

describe("можно ли повторить работу", () => {
  it("обычная генерация, готовая и неудачная, — да", () => {
    expect(canRepeatWork(work(), undefined)).toBe(true);
    expect(canRepeatWork(work({ status: "failed" }), undefined)).toBe(true);
  });

  it("правка кистью, готовая и неудачная, — нет", () => {
    expect(canRepeatWork(work({ brushEdit: true }), undefined)).toBe(false);
    expect(canRepeatWork(work({ brushEdit: true, status: "failed" }), undefined)).toBe(false);
  });

  it("правка «Редактора» — нет, как раньше", () => {
    expect(canRepeatWork(work({ modelId: "crop" }), undefined)).toBe(false);
  });

  it("увеличение: исходная — обычная генерация — да; исходная — правка кистью — нет; исходной нет — нет", () => {
    const upscaled = work({ upscale: { factor: 2, upscalerId: "up", sourceResultId: "00000000-0000-4000-8000-000000000003" } });
    expect(canRepeatWork(upscaled, upscaleOf(work()))).toBe(true);
    expect(canRepeatWork(upscaled, upscaleOf(work({ brushEdit: true })))).toBe(false);
    expect(canRepeatWork(work({ upscale: { factor: 2, upscalerId: "up", sourceResultId: null } }), undefined)).toBe(false);
  });
});

describe("отказ повтора по подробностям генерации", () => {
  it("у правки кистью — понятная причина, у обычной — нет отказа", () => {
    const params = { kind: "image", resolution: "1K", aspect: "1:1" } as const;
    expect(repeatRefusal({ params })).toBeNull();
    expect(repeatRefusal({ params: { ...params, edit: { maskKey: "m", keepRest: true } } as GenerationDetails["params"] })).toMatch(/Править кистью/);
  });
});
