import { describe, expect, it } from "vitest";
import {
  PAGE_GAP_PX,
  decideRelease,
  decideTurn,
  flyToCard,
  lockAxis,
  pullLook,
  releaseVelocity,
  sheetLift,
  stripOffset,
  turnDuration,
} from "@/features/viewer/swipe";

// Свайпы просмотра на телефоне, как в «Фото» iPhone: вниз — закрыть, вверх — шторка, вбок — листание.

describe("направление жеста", () => {
  it("пока палец почти на месте — направление ещё не выбрано", () => {
    expect(lockAxis(4, -6)).toBeNull();
  });

  it("больше вбок — листание, больше вниз или вверх — вертикальный жест", () => {
    expect(lockAxis(30, 12)).toBe("horizontal");
    expect(lockAxis(-30, -12)).toBe("horizontal");
    expect(lockAxis(8, 30)).toBe("down");
    expect(lockAxis(-8, -30)).toBe("up");
  });
});

describe("скорость пальца при отпускании", () => {
  it("по последним точкам, а не от начала жеста", () => {
    // Долго стоял, потом резко дёрнул вниз: 60 px за 40 мс.
    const samples = [
      { at: 0, time: 0 },
      { at: 2, time: 400 },
      { at: 20, time: 420 },
      { at: 62, time: 440 },
    ];
    expect(releaseVelocity(samples)).toBeCloseTo(60 / 40);
  });

  it("одна точка или палец остановился до отпускания — скорость 0", () => {
    expect(releaseVelocity([{ at: 10, time: 0 }])).toBe(0);
    expect(releaseVelocity([{ at: 0, time: 0 }, { at: 80, time: 50 }, { at: 80, time: 400 }])).toBe(0);
  });
});

describe("закрыть или вернуть", () => {
  const height = 844;

  it("далеко утянул — закрыть; чуть-чуть и медленно — вернуть на место", () => {
    expect(decideRelease(200, 0.1, height)).toBe("commit");
    expect(decideRelease(40, 0.1, height)).toBe("cancel");
  });

  it("короткий резкий взмах тоже закрывает", () => {
    expect(decideRelease(40, 1.2, height)).toBe("commit");
  });

  it("взмах на пару пикселей — не жест", () => {
    expect(decideRelease(8, 2, height)).toBe("cancel");
  });

  it("утянул далеко, но резко повёл обратно — вернуть", () => {
    expect(decideRelease(200, -1.2, height)).toBe("cancel");
  });

  it("у маленькой шторки порог меньше: треть её высоты хватает", () => {
    expect(decideRelease(90, 0, 240)).toBe("commit");
    expect(decideRelease(90, 0, height)).toBe("cancel");
  });
});

describe("картинка за пальцем вниз", () => {
  const height = 800;

  it("на месте — как была", () => {
    expect(pullLook(0, 0, height)).toEqual({ x: 0, y: 0, scale: 1, backdrop: 1 });
  });

  it("едет за пальцем, уменьшается, фон светлеет", () => {
    const look = pullLook(20, 200, height);
    expect(look.x).toBe(20);
    expect(look.y).toBe(200);
    expect(look.scale).toBeLessThan(1);
    expect(look.scale).toBeGreaterThan(0.5);
    expect(look.backdrop).toBeLessThan(1);
    expect(look.backdrop).toBeGreaterThan(0);
  });

  it("дальше — меньше и светлее, но не меньше половины и фон не ниже нуля", () => {
    expect(pullLook(0, 400, height).scale).toBeLessThan(pullLook(0, 200, height).scale);
    expect(pullLook(0, 5000, height).scale).toBeGreaterThanOrEqual(0.5);
    expect(pullLook(0, 5000, height).backdrop).toBe(0);
  });

  it("палец выше начала — картинка идёт туго и не уменьшается", () => {
    const look = pullLook(0, -80, height);
    expect(look.y).toBeLessThan(0);
    expect(look.y).toBeGreaterThan(-80);
    expect(look.scale).toBe(1);
    expect(look.backdrop).toBe(1);
  });
});

describe("шторка за пальцем", () => {
  const height = 400;

  it("свайп вверх выдвигает её снизу на столько же", () => {
    expect(sheetLift(0, height)).toBe(400);
    expect(sheetLift(-150, height)).toBe(250);
    expect(sheetLift(-400, height)).toBe(0);
  });

  it("выше своей высоты идёт туго, вниз ниже края не уходит", () => {
    expect(sheetLift(-600, height)).toBeLessThan(0);
    expect(sheetLift(-600, height)).toBeGreaterThan(-200);
    expect(sheetLift(100, height)).toBe(400);
  });
});

describe("полёт в карточку ленты", () => {
  it("картинка встаёт на место карточки: центр в центре, заполняет её, лишнее обрезано", () => {
    // Картинка 400 × 200 по центру экрана, карточка — квадрат 100 × 100.
    const from = { left: 0, top: 300, width: 400, height: 200 };
    const card = { left: 20, top: 50, width: 100, height: 100 };
    const fly = flyToCard(from, card, 12);
    // Квадрат заполняется по короткой стороне: 200 → 100, масштаб 0,5.
    expect(fly.scale).toBeCloseTo(0.5);
    // Центр картинки (200, 400) уезжает в центр карточки (70, 100).
    expect(fly.x).toBeCloseTo(-130);
    expect(fly.y).toBeCloseTo(-300);
    // Видимая часть до масштаба — 200 × 200 по центру: по 100 обрезано слева и справа.
    expect(fly.insetX).toBeCloseTo(100);
    expect(fly.insetY).toBeCloseTo(0);
    // Скругление карточки 12 px — до масштаба вдвое больше.
    expect(fly.radius).toBeCloseTo(24);
  });

  it("та же форма — без обрезки", () => {
    const fly = flyToCard({ left: 0, top: 0, width: 300, height: 200 }, { left: 0, top: 0, width: 150, height: 100 }, 0);
    expect(fly.scale).toBeCloseTo(0.5);
    expect(fly.insetX).toBeCloseTo(0);
    expect(fly.insetY).toBeCloseTo(0);
  });
});

describe("листание: лента кадров за пальцем", () => {
  const width = 390;
  const page = width + PAGE_GAP_PX;

  it("с соседом лента идёт за пальцем ровно, но не дальше соседа", () => {
    expect(stripOffset(-150, width, true, true)).toBe(-150);
    expect(stripOffset(150, width, true, true)).toBe(150);
    expect(stripOffset(-900, width, true, true)).toBe(-page);
    expect(stripOffset(900, width, true, true)).toBe(page);
  });

  it("у края без соседа — сопротивление: туже пальца, чем дальше, тем туже, и не дальше ширины", () => {
    const near = stripOffset(-100, width, true, false);
    const far = stripOffset(-300, width, true, false);
    expect(near).toBeLessThan(0);
    expect(near).toBeGreaterThan(-100);
    expect(far).toBeLessThan(near);
    expect(far - near).toBeGreaterThan(-200 / 2);
    expect(stripOffset(-100_000, width, true, false)).toBeGreaterThan(-width);
    expect(stripOffset(100, width, false, true)).toBeCloseTo(-near);
  });
});

describe("листание: отпустили палец", () => {
  const width = 390;

  it("ушёл далеко — к соседу: влево — к следующей, вправо — к предыдущей", () => {
    expect(decideTurn(-200, 0, width, true, true)).toBe("next");
    expect(decideTurn(200, 0, width, true, true)).toBe("prev");
  });

  it("чуть-чуть и медленно — назад", () => {
    expect(decideTurn(-50, -0.1, width, true, true)).toBe("stay");
    expect(decideTurn(0, 0, width, true, true)).toBe("stay");
  });

  it("короткий резкий взмах — к соседу", () => {
    expect(decideTurn(-40, -1.2, width, true, true)).toBe("next");
    expect(decideTurn(40, 1.2, width, true, true)).toBe("prev");
  });

  it("ушёл далеко, но резко повёл обратно — назад", () => {
    expect(decideTurn(-200, 1.2, width, true, true)).toBe("stay");
  });

  it("на первой и последней работе за край не уходит", () => {
    expect(decideTurn(-200, -1.2, width, true, false)).toBe("stay");
    expect(decideTurn(200, 1.2, width, false, true)).toBe("stay");
  });
});

describe("листание: доезд до соседа", () => {
  it("после взмаха начинает со скорости пальца: быстрее взмах — короче доезд", () => {
    expect(turnDuration(100, 3)).toBeLessThan(turnDuration(100, 1.5));
  });

  it("медленно отпустили — обычная длительность, слишком резкий взмах — не мгновенно", () => {
    expect(turnDuration(300, 0)).toBe(turnDuration(300, 0.01));
    expect(turnDuration(300, 0)).toBeGreaterThan(250);
    expect(turnDuration(300, 100)).toBeGreaterThanOrEqual(150);
  });
});
