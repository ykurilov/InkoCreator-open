import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@ykurilov/ds-react";
import { describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { BACKGROUND_MODEL_ID, COLOR_MODEL_ID, CROP_MODEL_ID } from "@shared/api/edit-kinds";
import type { FeedItem } from "@shared/api/feed";
import { EXPIRED_CREDITS_NO_REFUND, failureMessage } from "@shared/failures";
import { FeedCard, hasExpiredRefundNotice } from "@/features/feed/FeedCard";
import { Frame, ImageEditDetails } from "@/features/viewer/ViewerParts";

vi.mock("@/features/feed/saving-previews", () => ({ useSavingPreview: () => null }));

// Карточки ленты и кадр просмотра:
// 1) pending для «Убрать фон» (BACKGROUND_MODEL_ID) показывает «Убираю фон…», а не «Сохраняю…» / «Идёт сохранение».
// 2) FailedCard не пишет «Кредиты вернулись», когда причина ошибки уже говорит об истёкшей партии кредитов.

const BASE_ITEM: FeedItem = {
  id: "00000000-0000-4000-8000-000000000101",
  generationId: "00000000-0000-4000-8000-000000000201",
  kind: "image",
  status: "pending",
  width: 1024,
  height: 1024,
  thumbhash: null,
  thumbUrl: null,
  previewUrl: null,
  isFavorite: false,
  modelId: "flux-2-pro",
  prompt: "Тестовая работа",
  failure: null,
  createdAt: "2026-12-22T00:00:00.000Z",
};

function renderWithProviders(element: ReturnType<typeof createElement>): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastProvider, null, createElement(Router, { ssrPath: "/", children: element })),
    ),
  );
}

describe("Pending подписи для «Убрать фон» в FeedCard и ViewerParts", () => {
  it("FeedCard для pending BACKGROUND_MODEL_ID показывает «Убираю фон…» вместо «Сохраняю…» и «Идёт сохранение»", () => {
    const html = renderWithProviders(createElement(FeedCard, { item: { ...BASE_ITEM, status: "pending", modelId: BACKGROUND_MODEL_ID } }));
    expect(html).toContain("Убираю фон…");
    expect(html).toContain('aria-label="Убираю фон…"');
    expect(html).not.toContain("Сохраняю…");
    expect(html).not.toContain("Идёт сохранение");
  });

  it("FeedCard для обычных правок (color / crop) по-прежнему показывает «Сохраняю…» и «Идёт сохранение»", () => {
    for (const modelId of [COLOR_MODEL_ID, CROP_MODEL_ID]) {
      const html = renderWithProviders(createElement(FeedCard, { item: { ...BASE_ITEM, status: "pending", modelId } }));
      expect(html).toContain("Сохраняю…");
      expect(html).toContain('aria-label="Идёт сохранение"');
      expect(html).not.toContain("Убираю фон…");
    }
  });

  it("ViewerParts Frame для pending BACKGROUND_MODEL_ID показывает «Убираю фон…», а для color — «Сохраняю…»", () => {
    const bgHtml = renderWithProviders(createElement(Frame, { item: { ...BASE_ITEM, status: "pending", modelId: BACKGROUND_MODEL_ID } }));
    expect(bgHtml).toContain("Убираю фон…");
    expect(bgHtml).not.toContain("Сохраняю…");

    const colorHtml = renderWithProviders(createElement(Frame, { item: { ...BASE_ITEM, status: "pending", modelId: COLOR_MODEL_ID } }));
    expect(colorHtml).toContain("Сохраняю…");
    expect(colorHtml).not.toContain("Убираю фон…");
  });
});

describe("FailedCard: подпись про возврат кредитов при истёкшей партии", () => {
  it("при обычной ошибке показывает «Кредиты вернулись»", () => {
    const html = renderWithProviders(
      createElement(FeedCard, {
        item: {
          ...BASE_ITEM,
          status: "failed",
          failure: { code: "timeout", message: failureMessage("timeout", "image") },
        },
      }),
    );
    expect(html).toContain("Генерация не уложилась в срок");
    expect(html).toContain("Кредиты вернулись");
    expect(html).toContain("Повторить");
  });

  it("при полностью сгоревшей партии (EXPIRED_CREDITS_NO_REFUND) не показывает «Кредиты вернулись»", () => {
    const message = failureMessage("content_rejected", "image", { refunded: 0 });
    expect(message).toContain(EXPIRED_CREDITS_NO_REFUND);
    const html = renderWithProviders(
      createElement(FeedCard, {
        item: { ...BASE_ITEM, status: "failed", failure: { code: "content_rejected", message } },
      }),
    );
    expect(html).toContain(EXPIRED_CREDITS_NO_REFUND);
    expect(html).not.toContain("Кредиты вернулись");
    expect(html).toContain("Повторить");
  });

  it("при частичной потере кредитов (фразы об истёкшей партии / невернувшихся кредитах) не показывает «Кредиты вернулись»", () => {
    const messages = [
      "Генерация не уложилась в срок. Часть кредитов вернулась, остальные не вернулись — срок их партии уже истёк",
      "Модель отказалась выполнять это по своим правилам. Часть кредитов не вернулась — срок их партии истёк",
      "Сервис временно недоступен. Сгоревшие кредиты не возвращаются",
    ];
    for (const message of messages) {
      expect(hasExpiredRefundNotice(message), message).toBe(true);
      const html = renderWithProviders(
        createElement(FeedCard, {
          item: { ...BASE_ITEM, status: "failed", failure: { code: "timeout", message } },
        }),
      );
      expect(html, message).not.toContain("Кредиты вернулись");
      expect(html, message).toContain("Повторить");
    }
  });

  it("не даёт ложных срабатываний на обычные сообщения об ошибках и пустую причину", () => {
    expect(hasExpiredRefundNotice(null)).toBe(false);
    expect(hasExpiredRefundNotice(undefined)).toBe(false);
    expect(hasExpiredRefundNotice("")).toBe(false);
    expect(hasExpiredRefundNotice(failureMessage("provider_unavailable", "image"))).toBe(false);
    expect(hasExpiredRefundNotice(failureMessage("timeout", "image"))).toBe(false);
  });

  it("FailedCard для «Убрать фон» (BACKGROUND_MODEL_ID) показывает возврат кредитов и не показывает «Вернуться к правке» и «Повторить»", () => {
    const html = renderWithProviders(
      createElement(FeedCard, {
        item: {
          ...BASE_ITEM,
          status: "failed",
          modelId: BACKGROUND_MODEL_ID,
          failure: { code: "timeout", message: failureMessage("timeout", "image") },
        },
      }),
    );
    expect(html).toContain("Кредиты вернулись");
    expect(html).not.toContain("Вернуться к правке");
    expect(html).not.toContain("Повторить");

    const expiredMsg = failureMessage("content_rejected", "image", { refunded: 0 });
    const expiredHtml = renderWithProviders(
      createElement(FeedCard, {
        item: {
          ...BASE_ITEM,
          status: "failed",
          modelId: BACKGROUND_MODEL_ID,
          failure: { code: "content_rejected", message: expiredMsg },
        },
      }),
    );
    expect(expiredHtml).not.toContain("Кредиты вернулись");
    expect(expiredHtml).not.toContain("Вернуться к правке");
    expect(expiredHtml).not.toContain("Повторить");
  });

  it("FailedCard для обычной правки (color) по-прежнему показывает «Вернуться к правке» и не показывает возврат кредитов", () => {
    const html = renderWithProviders(
      createElement(FeedCard, {
        item: {
          ...BASE_ITEM,
          status: "failed",
          modelId: COLOR_MODEL_ID,
          failure: { code: "internal", message: "Ошибка сохранения" },
        },
      }),
    );
    expect(html).toContain("Вернуться к правке");
    expect(html).not.toContain("Кредиты вернулись");
  });
});

describe("ImageEditDetails: подпись «Убрать фон» по статусам", () => {
  it("показывает «Главный объект вырезан…» только для ready, но не для pending и failed", () => {
    const readyHtml = renderWithProviders(
      createElement(ImageEditDetails, { item: { ...BASE_ITEM, status: "ready", modelId: BACKGROUND_MODEL_ID } }),
    );
    expect(readyHtml).toContain("Главный объект вырезан из исходной картинки нейросетью");

    for (const status of ["pending", "failed"] as const) {
      const html = renderWithProviders(
        createElement(ImageEditDetails, {
          item: {
            ...BASE_ITEM,
            status,
            modelId: BACKGROUND_MODEL_ID,
            failure: status === "failed" ? { code: "timeout", message: "Ошибка" } : null,
          },
        }),
      );
      expect(html, status).not.toContain("Главный объект вырезан");
    }
  });
});
