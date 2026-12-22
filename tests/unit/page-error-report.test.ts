import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Отчёты об ошибках страницы в журнал (src/lib/pageErrorReport.ts). Сбой отрисовки ловит граница (src/lib/renderGuard.tsx):
// до окна он не доходит, поэтому граница отправляет его сама — с местом в дереве компонентов, один раз.

async function setup() {
  vi.resetModules();
  const win = new EventTarget();
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", { origin: "https://studio.example.com", pathname: "/r/abc" });
  vi.stubGlobal("fetch", fetchMock);
  const module = await import("@/lib/pageErrorReport");
  module.reportPageErrors();
  const sent = () => fetchMock.mock.calls.map((call) => JSON.parse(String((call as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>);
  const windowError = (error: Error) =>
    win.dispatchEvent(Object.assign(new Event("error"), { error, message: error.message, filename: "https://studio.example.com/assets/main.js", lineno: 1, colno: 2 }));
  return { module, sent, windowError };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("сбой отрисовки в журнале", () => {
  it("уходит видом error с пометкой react-render (её понимает и старая копия сервера), страницей и местом в дереве", async () => {
    const { module, sent } = await setup();
    module.reportRenderCrash(new TypeError("Cannot read properties of undefined (reading 'url')"), "\n    at ViewerScreen\n    at Viewer");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      kind: "error",
      source: "react-render",
      name: "TypeError",
      message: "Cannot read properties of undefined (reading 'url')",
      page: "/r/abc",
    });
    expect(String(sent()[0]!.stack)).toContain("at ViewerScreen");
  });

  it("одна и та же ошибка не уходит дважды — ни повтором, ни через окно", async () => {
    const { module, sent, windowError } = await setup();
    const error = new TypeError("x is undefined");
    module.reportRenderCrash(error, "\n    at A");
    module.reportRenderCrash(error, "\n    at A");
    windowError(error);
    expect(sent()).toHaveLength(1);
  });

  it("тот же текст в другой части экрана — отдельный отчёт; в той же части — один", async () => {
    const { module, sent } = await setup();
    module.reportRenderCrash(new TypeError("x is undefined"), "\n    at Feed");
    module.reportRenderCrash(new TypeError("x is undefined"), "\n    at Feed");
    module.reportRenderCrash(new TypeError("x is undefined"), "\n    at AgentPanelRoot");
    expect(sent()).toHaveLength(2);
  });

  it("у сбоя отрисовки свой предел: прочие ошибки его не съедают", async () => {
    const { module, sent, windowError } = await setup();
    for (let n = 0; n < 6; n++) windowError(new Error(`window ${n}`));
    expect(sent()).toHaveLength(5);
    for (let n = 0; n < 5; n++) module.reportRenderCrash(new Error(`render ${n}`), "");
    expect(sent()).toHaveLength(8);
    expect(sent().filter((report) => report.source === "react-render")).toHaveLength(3);
  });
});
