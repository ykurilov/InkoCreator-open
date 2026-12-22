const MAX_STEPS = 200;

export type History<T> = { past: T[]; present: T; future: T[]; mergeKey: string | null };
export const startHistory = <T>(present: T): History<T> => ({ past: [], present, future: [], mergeKey: null });
export const canUndo = (history: History<unknown>) => history.past.length > 0;
export const canRedo = (history: History<unknown>) => history.future.length > 0;

export function record<T>(history: History<T>, next: T, mergeKey?: string): History<T> {
  if (Object.is(next, history.present)) return history;
  if (mergeKey && history.mergeKey === mergeKey) return { ...history, present: next, future: [] };
  return { past: [...history.past, history.present].slice(-MAX_STEPS), present: next, future: [], mergeKey: mergeKey ?? null };
}

export function undo<T>(history: History<T>): History<T> {
  if (!history.past.length) return history;
  return { past: history.past.slice(0, -1), present: history.past[history.past.length - 1] as T, future: [history.present, ...history.future], mergeKey: null };
}

export function redo<T>(history: History<T>): History<T> {
  if (!history.future.length) return history;
  const [next, ...rest] = history.future;
  return { past: [...history.past, history.present], present: next as T, future: rest, mergeKey: null };
}
