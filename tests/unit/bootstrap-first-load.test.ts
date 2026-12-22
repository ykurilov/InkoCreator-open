import { afterEach, describe, expect, it, vi } from "vitest";
import { INLINE_BOOTSTRAP_ID } from "@shared/inline-bootstrap";

// Стартовые данные просят сразу несколько частей экрана. Пока первая ждёт данные из страницы (они в самом её конце),
// остальные не идут в сеть отдельно, а ждут тот же ответ. После него — снова сеть (повтор после входа).

vi.mock("@/lib/auth-client", () => ({ loadUser: vi.fn(async () => null) }));
vi.mock("@/lib/visit", () => ({ keepVisit: vi.fn() }));

function streamingDocument() {
  let node: { textContent: string; remove(): void } | null = null;
  const listeners: Array<() => void> = [];
  const doc = {
    readyState: "loading" as DocumentReadyState,
    getElementById: (id: string) => (id === INLINE_BOOTSTRAP_ID ? node : null),
    querySelector: () => null,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "DOMContentLoaded") listeners.push(listener);
    },
  };
  return {
    doc,
    finish(json: string) {
      node = { textContent: json, remove: () => (node = null) };
      doc.readyState = "interactive";
      for (const listener of listeners) listener();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("первый стартовый ответ", () => {
  it("одновременные просьбы ждут данные из страницы, а не идут в сеть", async () => {
    const page = streamingDocument();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ user: { id: "net" } }), { status: 200 }));
    vi.stubGlobal("document", page.doc);
    vi.stubGlobal("fetch", fetchMock);
    const { fetchBootstrap } = await import("@/lib/bootstrap");

    const first = fetchBootstrap();
    const second = fetchBootstrap();
    page.finish(JSON.stringify({ user: { id: "inline" } }));

    expect((await first).user.id).toBe("inline");
    expect((await second).user.id).toBe("inline");
    expect(fetchMock).not.toHaveBeenCalled();

    // Первый ответ получен: следующий старт (после входа, смены аккаунта) — свежий, из сети.
    expect((await fetchBootstrap()).user.id).toBe("net");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
