export type CardBox = { key: string; top: number; bottom: number; left: number };
export type Viewport = { top: number; bottom: number };
export type ScrollDirection = "down" | "up";
export type Margins = { ahead: number; behind: number };

export function loadOrder(boxes: readonly CardBox[], viewport: Viewport, direction: ScrollDirection, margins: Margins): string[] {
  const visible: CardBox[] = [];
  const near: { key: string; rank: number }[] = [];
  for (const card of boxes) {
    if (card.bottom <= card.top) continue;
    if (card.bottom > viewport.top && card.top < viewport.bottom) {
      visible.push(card);
      continue;
    }
    const below = card.top >= viewport.bottom;
    const distance = below ? card.top - viewport.bottom : viewport.top - card.bottom;
    const ahead = below === (direction === "down");
    if (distance < (ahead ? margins.ahead : margins.behind)) near.push({ key: card.key, rank: ahead ? distance : margins.ahead + distance });
  }
  visible.sort((a, b) => a.top - b.top || a.left - b.left);
  near.sort((a, b) => a.rank - b.rank);
  return [...visible.map((c) => c.key), ...near.map((c) => c.key)];
}

export type ImageQueueOptions = {
  limit: number;
  margins: () => Margins;
  timeoutMs: number;
  fastMs: number;
  near?: () => Iterable<string>;
  boxOf: (key: string) => CardBox | null;
  viewport: () => Viewport;
  schedule: (run: () => void) => void;
};

export type ImageQueue = {
  enqueue(key: string, start: () => void, stop?: () => void): (loaded?: boolean) => void;
  update(direction?: ScrollDirection): void;
};

type Entry = { key: string; start: () => void; stop?: () => void; timer?: ReturnType<typeof setTimeout>; startedAt?: number };

export function createImageQueue({ limit, margins, timeoutMs, fastMs, near, boxOf, viewport, schedule }: ImageQueueOptions): ImageQueue {
  const waiting = new Map<string, Entry>();
  const active = new Map<string, Entry>();
  let direction: ScrollDirection = "down";
  let planned = false;
  const recent: number[] = [];

  const took = (ms: number) => {
    recent.push(ms);
    if (recent.length > 3) recent.shift();
  };
  const fast = () => recent.length > 0 && [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 2)]! < fastMs;
  const leave = (entry: Entry) => {
    clearTimeout(entry.timer);
    if (active.get(entry.key) === entry) active.delete(entry.key);
  };
  const plan = () => {
    if (planned) return;
    planned = true;
    schedule(run);
  };

  const run = () => {
    planned = false;
    const view = viewport();
    const edges = margins();
    for (const entry of [...active.values()]) {
      const box = entry.stop && boxOf(entry.key);
      if (!box || box.bottom <= box.top || loadOrder([box], view, direction, edges).length > 0) continue;
      leave(entry);
      waiting.set(entry.key, entry);
      entry.stop!();
    }
    const wide = fast();
    if ((!wide && active.size >= limit) || waiting.size === 0) return;
    const boxes: CardBox[] = [];
    for (const key of near ? near() : waiting.keys()) {
      if (!waiting.has(key)) continue;
      const box = boxOf(key);
      if (box) boxes.push(box);
    }
    const onScreen = new Set(boxes.filter((b) => b.bottom > view.top && b.top < view.bottom).map((b) => b.key));
    for (const key of loadOrder(boxes, view, direction, edges)) {
      if (active.size >= limit && !(wide && onScreen.has(key))) break;
      const entry = waiting.get(key)!;
      waiting.delete(key);
      active.set(key, entry);
      entry.timer = setTimeout(() => {
        if (active.get(key) !== entry) return;
        active.delete(key);
        took(timeoutMs);
        plan();
      }, timeoutMs);
      entry.startedAt = Date.now();
      entry.start();
    }
  };

  return {
    enqueue(key, start, stop) {
      const entry: Entry = { key, start, stop };
      waiting.set(key, entry);
      plan();
      return (loaded) => {
        if (waiting.get(key) === entry) waiting.delete(key);
        const wasActive = active.get(key) === entry;
        if (wasActive && loaded) took(Date.now() - entry.startedAt!);
        leave(entry);
        if (wasActive) plan();
      };
    },
    update(next) {
      if (next) direction = next;
      plan();
    },
  };
}
