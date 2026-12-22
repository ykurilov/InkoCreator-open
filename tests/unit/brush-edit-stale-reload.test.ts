import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@ykurilov/ds-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedItem } from "@shared/api/feed";
import { publicCatalog } from "@shared/catalog";

// BrushEdit должен захватывать holdStaleReload() при монтировании и освобождать при размонтировании,
// чтобы автоперезагрузка после деплоя не стирала несохранённую маску или рамки.

const effects: Array<() => void | (() => void)> = [];
const releaseSpy = vi.fn();
const holdSpy = vi.fn(() => releaseSpy);

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (fn: () => void | (() => void)) => {
      effects.push(fn);
    },
  };
});

vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

vi.mock("@/lib/staleBuildReload", () => ({
  holdStaleReload: () => holdSpy(),
}));

vi.mock("@/features/viewer/layers", () => ({
  useViewerLayers: () => ({}),
  useFocusInside: () => {},
}));

vi.mock("@/features/prompt-bar/sheet-gestures", () => ({
  useBackToClose: () => ({ open: () => {} }),
}));

const ITEM: FeedItem = {
  id: "00000000-0000-4000-8000-000000000701",
  generationId: "00000000-0000-4000-8000-000000000702",
  kind: "image",
  status: "ready",
  width: 1024,
  height: 1024,
  thumbhash: null,
  thumbUrl: null,
  previewUrl: null,
  isFavorite: false,
  modelId: "flux-2-pro",
  prompt: "Тест кисти",
  failure: null,
  createdAt: "2026-12-22T00:00:00.000Z",
};

afterEach(() => {
  effects.length = 0;
  holdSpy.mockClear();
  releaseSpy.mockClear();
  vi.unstubAllGlobals();
});

describe("BrushEdit: защита от автоперезагрузки после деплоя (holdStaleReload)", () => {
  it("вызывает holdStaleReload() при монтировании и освобождает при размонтировании", async () => {
    const doc = Object.assign(new EventTarget(), { querySelector: () => null });
    const win = Object.assign(new EventTarget(), {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);

    const { BrushEdit } = await import("@/features/viewer/BrushEdit");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const catalog = publicCatalog(1);
    client.setQueryData(["catalog"], catalog);
    client.setQueryData(["balance"], 1000);

    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          ToastProvider,
          null,
          createElement(BrushEdit, { item: ITEM, catalog, onClose: () => {}, onLaunched: () => true }),
        ),
      ),
    );

    expect(holdSpy).not.toHaveBeenCalled();

    const cleanups: Array<() => void> = [];
    for (const effect of effects) {
      const cleanup = effect();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    }

    expect(holdSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).not.toHaveBeenCalled();

    for (const cleanup of cleanups) cleanup();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });
});
