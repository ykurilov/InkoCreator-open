import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const effects: Array<() => void | (() => void)> = [];

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (fn: () => void | (() => void)) => {
      effects.push(fn);
    },
  };
});

vi.mock("@/lib/staleBuildReload", () => ({
  holdStaleReload: () => () => {},
}));

vi.mock("@/features/viewer/layers", () => ({
  useFocusInside: () => {},
}));

vi.mock("@/features/prompt-bar/sheet-gestures", () => ({
  useBackToClose: () => ({ open: () => {} }),
}));

function fireBeforeUnload(win: EventTarget) {
  const event = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
  let assignedReturnValue: unknown = undefined;
  Object.defineProperty(event, "returnValue", {
    configurable: true,
    get: () => assignedReturnValue,
    set: (v) => { assignedReturnValue = v; },
  });
  win.dispatchEvent(event);
  return { prevented: event.defaultPrevented, returnValue: assignedReturnValue };
}

function runEffects() {
  const cleanups: Array<() => void> = [];
  for (const effect of effects) {
    const cleanup = effect();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
  effects.length = 0;
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

afterEach(() => {
  effects.length = 0;
  vi.unstubAllGlobals();
});

describe("useBeforeUnload и useEditorShell: предупреждение при закрытии вкладки", () => {
  it("useBeforeUnload не мешает, когда неактивен, и вызывает preventDefault при активном флаге (boolean и ref)", async () => {
    const win = new EventTarget();
    vi.stubGlobal("window", win);

    const { useBeforeUnload } = await import("@/features/viewer/editor/editor-shared");

    function BoolHarness({ active }: { active: boolean }) {
      useBeforeUnload(active);
      return null;
    }

    renderToStaticMarkup(createElement(BoolHarness, { active: false }));
    let cleanup = runEffects();
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });
    cleanup();

    renderToStaticMarkup(createElement(BoolHarness, { active: true }));
    cleanup = runEffects();
    expect(fireBeforeUnload(win)).toEqual({ prevented: true, returnValue: "" });
    cleanup();
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });

    const activeRef = { current: false };
    function RefHarness() {
      useBeforeUnload(activeRef);
      return null;
    }

    renderToStaticMarkup(createElement(RefHarness));
    cleanup = runEffects();
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });
    activeRef.current = true;
    expect(fireBeforeUnload(win)).toEqual({ prevented: true, returnValue: "" });
    activeRef.current = false;
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });
    cleanup();
  });

  it("useEditorShell предупреждает при несохранённой правке или сохранении, и молчит на чистом редакторе", async () => {
    const win = new EventTarget();
    vi.stubGlobal("window", win);

    const { useEditorShell } = await import("@/features/viewer/editor/editor-shared");

    const savingRef = { current: false };
    const unsavedRef = { current: false };
    const rootRef = { current: null };

    function ShellHarness() {
      useEditorShell({ onClose: () => {}, savingRef, unsavedRef, rootRef });
      return null;
    }

    renderToStaticMarkup(createElement(ShellHarness));
    const cleanup = runEffects();

    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });

    unsavedRef.current = true;
    expect(fireBeforeUnload(win)).toEqual({ prevented: true, returnValue: "" });

    unsavedRef.current = false;
    savingRef.current = true;
    expect(fireBeforeUnload(win)).toEqual({ prevented: true, returnValue: "" });

    savingRef.current = false;
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });

    cleanup();
    unsavedRef.current = true;
    expect(fireBeforeUnload(win)).toEqual({ prevented: false, returnValue: undefined });
  });
});
