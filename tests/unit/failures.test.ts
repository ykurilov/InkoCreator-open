import { describe, expect, it } from "vitest";
import { toFeedItem, type FeedRow } from "@server/feed/items";
import { BACKGROUND_MODEL_ID, COLOR_MODEL_ID, CROP_MODEL_ID, LAYERS_MODEL_ID } from "@shared/api/edit-kinds";
import {
  EDIT_SAVE_FAILED,
  EXPIRED_CREDITS_NO_REFUND,
  EXPIRED_CREDITS_PARTIAL_REFUND,
  failureMessage,
} from "@shared/failures";
import { testConfig } from "../helpers/app";

const config = testConfig();
const now = new Date("2026-12-22T00:00:00Z");

function makeFailedRow(overrides: Partial<FeedRow> & { failureCode?: string; kind?: "image" | "video" } = {}): FeedRow {
  const { failureCode = "provider_unavailable", kind = "image", ...rest } = overrides;
  return {
    result: {
      id: "00000000-0000-4000-8000-000000000001",
      generationId: "00000000-0000-4000-8000-000000000002",
      userId: "00000000-0000-4000-8000-000000000003",
      variantIndex: 0,
      kind,
      status: "failed",
      width: 512,
      height: 512,
      originalKey: null,
      previewKey: null,
      middleKey: null,
      thumbKey: null,
      clipKey: null,
      lastFrameKey: null,
      durationMs: null,
      hasAudio: null,
      bytes: null,
      mime: null,
      thumbhash: null,
      providerImageUuid: null,
      providerCostUsd: null,
      failureCode,
      isFavorite: false,
      favoritedAt: null,
      deletedAt: null,
      fileExpiredAt: null,
      createdAt: now,
      readyAt: null,
    },
    prompt: "тест",
    modelId: "gpt-image-2.5-flare",
    transparent: false,
    ...rest,
  };
}

describe("failureMessage и частичное сгорание возврата", () => {
  it("при refunded === 0 возвращает EXPIRED_CREDITS_NO_REFUND", () => {
    expect(failureMessage("provider_unavailable", "image", { refunded: 0 })).toBe(
      `Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`,
    );
    expect(failureMessage("timeout", "image", { refunded: 0 })).toBe(
      `Генерация не уложилась в срок. ${EXPIRED_CREDITS_NO_REFUND}`,
    );
  });

  it("при partialExpired === true возвращает EXPIRED_CREDITS_PARTIAL_REFUND", () => {
    expect(EXPIRED_CREDITS_PARTIAL_REFUND).toBe("Часть кредитов не вернулась — срок их партии уже истёк");
    expect(failureMessage("provider_unavailable", "image", { partialExpired: true })).toBe(
      `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    );
    expect(failureMessage("provider_no_funds", "video", { partialExpired: true })).toBe(
      `Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    );
    expect(failureMessage("timeout", "image", { partialExpired: true })).toBe(
      `Генерация не уложилась в срок. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    );
    expect(failureMessage("unknown", "video", { partialExpired: true })).toBe(
      `Не удалось получить видео. ${EXPIRED_CREDITS_PARTIAL_REFUND}`,
    );
  });

  it("toFeedItem различает полный невозврат (0), частичное сгорание (0 < refunded < pricePerImage) и полный возврат", () => {
    const none = toFeedItem(config, makeFailedRow({ variantRefunded: 0, pricePerImage: 30 }), now);
    expect(none.failure?.message).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_NO_REFUND}`);

    const partial = toFeedItem(config, makeFailedRow({ variantRefunded: 20, pricePerImage: 30 }), now);
    expect(partial.failure?.message).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);

    const full = toFeedItem(config, makeFailedRow({ variantRefunded: 30, pricePerImage: 30 }), now);
    expect(full.failure?.message).toBe("Сервис временно недоступен, кредиты вернулись");
  });

  it("toFeedItem не применяет EDIT_SAVE_FAILED к background-removal, но сохраняет его для бесплатных правок", () => {
    for (const modelId of [CROP_MODEL_ID, COLOR_MODEL_ID, LAYERS_MODEL_ID]) {
      const item = toFeedItem(config, makeFailedRow({ modelId, failureCode: "timeout" }), now);
      expect(item.failure?.message, modelId).toBe(EDIT_SAVE_FAILED);
    }

    const bgNormal = toFeedItem(
      config,
      makeFailedRow({ modelId: BACKGROUND_MODEL_ID, failureCode: "timeout", variantRefunded: null, pricePerImage: 30 }),
      now,
    );
    expect(bgNormal.failure?.message).toBe("Генерация не уложилась в срок");
    expect(bgNormal.failure?.message).not.toBe(EDIT_SAVE_FAILED);

    const bgPartial = toFeedItem(
      config,
      makeFailedRow({ modelId: BACKGROUND_MODEL_ID, failureCode: "provider_unavailable", variantRefunded: 10, pricePerImage: 30 }),
      now,
    );
    expect(bgPartial.failure?.message).toBe(`Сервис временно недоступен. ${EXPIRED_CREDITS_PARTIAL_REFUND}`);
  });
});
