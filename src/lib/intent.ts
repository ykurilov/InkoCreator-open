export const HOVER_INTENT_MS = 200;
export const TOUCH_PRESS_MS = 120;

type Action = () => void | (() => void);
type Options = { speculative?: () => boolean };

export function createIntent(action: Action, { speculative = () => true }: Options = {}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  let phase: "idle" | "waiting" | "started" | "committed" = "idle";
  let pressing = false;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const run = () => {
    const undo = action();
    cancel = typeof undo === "function" ? undo : undefined;
  };
  const startAfter = (delayMs: number) => {
    phase = "waiting";
    timer = setTimeout(() => { timer = undefined; phase = "started"; run(); }, delayMs);
  };
  const commit = () => {
    clearTimer();
    if (phase !== "started") run();
    cancel = undefined;
    phase = "committed";
  };

  return {
    hover() { if (phase === "idle" && speculative()) startAfter(HOVER_INTENT_MS); },
    leave() {
      clearTimer();
      pressing = false;
      if (phase === "started") cancel?.();
      cancel = undefined;
      phase = "idle";
    },
    now: commit,
    press() {
      if (phase !== "idle" || !speculative()) return;
      pressing = true;
      startAfter(TOUCH_PRESS_MS);
    },
    release() {
      if (!pressing) return;
      pressing = false;
      commit();
    },
  };
}
