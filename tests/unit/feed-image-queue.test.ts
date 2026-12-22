import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createImageQueue, loadOrder, type CardBox, type Viewport } from "@/features/feed/image-queue";

// Очередь картинок ленты: на медленной сети браузер, получив сразу десятки картинок, делит линию между всеми, и видимые
// приходят последними, а запросы данных ждут за ними. Очередь пускает несколько картинок разом: сначала видимые
// (сверху вниз, слева направо), потом ближайшие по направлению прокрутки, чуть позже — немного позади.

const box = (key: string, top: number, height = 300, left = 0): CardBox => ({ key, top, bottom: top + height, left });
const screen: Viewport = { top: 0, bottom: 1000 };
const margins = { ahead: 1000, behind: 500 };

describe("порядок загрузки", () => {
  it("видимые первыми — сверху вниз и слева направо, потом впереди по прокрутке ближние, потом немного позади", () => {
    const boxes = [
      box("below-far", 1700),
      box("visible-right", 0, 300, 400),
      box("above", -600),
      box("below-near", 1100),
      box("visible-left", 0, 300, 0),
      box("visible-low", 650),
    ];
    expect(loadOrder(boxes, screen, "down", margins)).toEqual(["visible-left", "visible-right", "visible-low", "below-near", "below-far", "above"]);
  });

  it("прокрутка вверх: впереди — то, что выше экрана", () => {
    const boxes = [box("below", 1100), box("above", -500), box("visible", 100)];
    expect(loadOrder(boxes, screen, "up", margins)).toEqual(["visible", "above", "below"]);
  });

  it("дальние и невидимые карточки (нулевого размера — скрытая вкладка) не грузятся вовсе", () => {
    const boxes = [box("visible", 0), box("too-far", 2100), box("too-far-behind", -900), { key: "hidden", top: 0, bottom: 0, left: 0 }];
    expect(loadOrder(boxes, screen, "down", margins)).toEqual(["visible"]);
  });

  it("частично видимая карточка — видимая", () => {
    expect(loadOrder([box("edge", 950)], screen, "down", margins)).toEqual(["edge"]);
    expect(loadOrder([box("edge-top", -250)], screen, "up", margins)).toEqual(["edge-top"]);
  });
});

function harness(limit: number, boxes: CardBox[], near?: () => Iterable<string>) {
  const positions = new Map(boxes.map((b) => [b.key, b]));
  let view = screen;
  const started: string[] = [];
  const stopped: string[] = [];
  // Пересчёт — в следующем кадре, как в странице: пачка добавлений считается одним разом.
  const planned: (() => void)[] = [];
  const flush = () => planned.splice(0).forEach((run) => run());
  const queue = createImageQueue({
    limit,
    margins: () => margins,
    timeoutMs: 8000,
    fastMs: 150,
    near,
    boxOf: (key) => positions.get(key) ?? null,
    viewport: () => view,
    schedule: (run) => planned.push(run),
  });
  const releases = new Map<string, (loaded?: boolean) => void>();
  return {
    started,
    stopped,
    flush,
    add(...keys: string[]) {
      for (const key of keys)
        releases.set(
          key,
          queue.enqueue(
            key,
            () => started.push(key),
            () => stopped.push(key),
          ),
        );
      flush();
    },
    release(key: string) {
      releases.get(key)!(true);
      flush();
    },
    scroll(top: number, direction: "down" | "up") {
      view = { top, bottom: top + 1000 };
      queue.update(direction);
      flush();
    },
  };
}

describe("очередь картинок", () => {
  it("разом идут не больше предела, первыми — видимые; пришла картинка — пускается следующая", () => {
    const h = harness(3, [box("c", 1100), box("a1", 0), box("a2", 0, 300, 400), box("b", 400), box("d", 1500)]);
    h.add("c", "a1", "a2", "b", "d");
    expect(h.started).toEqual(["a1", "a2", "b"]);
    h.release("a2");
    expect(h.started).toEqual(["a1", "a2", "b", "c"]);
    h.release("a1");
    h.release("b");
    expect(h.started).toEqual(["a1", "a2", "b", "c", "d"]);
  });

  it("убранная до старта карточка не грузится, а повторный отказ ничего не ломает", () => {
    const h = harness(1, [box("a", 0), box("b", 400), box("c", 700)]);
    h.add("a", "b", "c");
    h.release("b");
    h.release("a");
    h.release("a");
    expect(h.started).toEqual(["a", "c"]);
  });

  it("дальняя карточка ждёт прокрутки, а после неё идёт первой", () => {
    const h = harness(3, [box("top", 0), box("far", 3000)]);
    h.add("top", "far");
    expect(h.started).toEqual(["top"]);
    h.scroll(2500, "down");
    expect(h.started).toEqual(["top", "far"]);
  });

  it("после прокрутки новые видимые обгоняют те, что остались за экраном", () => {
    const boxes = Array.from({ length: 12 }, (_, i) => box(`card-${i}`, i * 400));
    const h = harness(2, boxes);
    h.add(...boxes.map((b) => b.key));
    expect(h.started).toEqual(["card-0", "card-1"]);
    h.scroll(2400, "down");
    h.release("card-0");
    h.release("card-1");
    expect(h.started).toEqual(["card-0", "card-1", "card-6", "card-7"]);
  });

  it("в расчёт идут только карточки рядом с экраном, остальные даже не меряются", () => {
    const h = harness(3, [box("a", 0), box("b", 400), box("c", 700)], () => ["a", "c"]);
    h.add("a", "b", "c");
    expect(h.started).toEqual(["a", "c"]);
  });

  it("улетевшая за экран загрузка останавливается и отдаёт место, вернулись — грузится снова", () => {
    const boxes = Array.from({ length: 20 }, (_, i) => box(`card-${i}`, i * 400));
    const h = harness(2, boxes);
    h.add(...boxes.map((b) => b.key));
    expect(h.started).toEqual(["card-0", "card-1"]);
    h.scroll(6000, "down");
    expect(h.stopped).toEqual(["card-0", "card-1"]);
    expect(h.started).toEqual(["card-0", "card-1", "card-15", "card-16"]);
    h.release("card-15");
    h.release("card-16");
    h.scroll(0, "up");
    // Две прошлые пришли мгновенно — канал быстрый, видимые идут все сразу.
    expect(h.started.slice(-3)).toEqual(["card-0", "card-1", "card-2"]);
  });
});

describe("срок загрузки", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("зависшая картинка по сроку отдаёт место следующей, а её поздний приход лишнего места не освобождает", () => {
    const h = harness(1, [box("a", 0), box("b", 400), box("c", 700)]);
    h.add("a", "b", "c");
    expect(h.started).toEqual(["a"]);
    vi.advanceTimersByTime(7999);
    h.flush();
    expect(h.started).toEqual(["a"]);
    vi.advanceTimersByTime(1);
    h.flush();
    expect(h.started).toEqual(["a", "b"]);
    h.release("a");
    expect(h.started).toEqual(["a", "b"]);
    h.release("b");
    expect(h.started).toEqual(["a", "b", "c"]);
  });

  it("пришедшая вовремя картинка срок не запускает", () => {
    const h = harness(1, [box("a", 0), box("b", 400), box("c", 700)]);
    h.add("a", "b", "c");
    vi.advanceTimersByTime(4000);
    h.release("a");
    vi.advanceTimersByTime(4000);
    h.flush();
    expect(h.started).toEqual(["a", "b"]);
  });
});

describe("быстрый канал", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const boxes = [...Array.from({ length: 8 }, (_, i) => box(`v${i}`, 0, 300, i * 100)), box("below", 1100), box("below2", 1200)];

  it("картинки приходят быстро (тёплый кэш, быстрая сеть) — видимые идут все сразу, за экраном — по-прежнему по пределу", () => {
    const h = harness(3, boxes);
    h.add("v0", "v1", "v2");
    vi.advanceTimersByTime(40);
    for (const key of ["v0", "v1", "v2"]) h.release(key);
    h.add("v3", "v4", "v5", "v6", "v7", "below", "below2");
    expect(h.started).toEqual(["v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7"]);
    h.release("v3");
    h.release("v4");
    h.release("v5");
    h.release("v6");
    expect(h.started.slice(8)).toEqual(["below", "below2"]);
  });

  it("медленные картинки — видимые тоже по пределу", () => {
    const h = harness(3, boxes);
    h.add("v0", "v1", "v2");
    vi.advanceTimersByTime(900);
    for (const key of ["v0", "v1", "v2"]) h.release(key);
    h.add("v3", "v4", "v5", "v6", "v7");
    expect(h.started).toEqual(["v0", "v1", "v2", "v3", "v4", "v5"]);
  });
});
