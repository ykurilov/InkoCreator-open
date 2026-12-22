import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { areaPending, areaStroke, brushAreaKinds, brushAreaStatus, maskAlpha, withAreaStroke } from "@/features/viewer/brush-areas";
import { spendZone, zoneOps, type BrushStroke } from "@/features/viewer/brush-zones";
import { areaMaskError } from "@/features/viewer/editor/masks/area-mask-text";
import type { AreaState } from "@/features/viewer/editor/masks/useAreaMasks";
import type { MaskArea } from "@shared/api/image-masks";

// Выделения нейросетью в «Править кистью»: одно нажатие выделяет главный объект, фон или небо — как в
// «Редакторе». Выделенное — штрих текущего инструмента: с кистью — что изменить, с ластиком — что убрать. Дальше его
// можно докрасить, отменить или подчистить: в режиме «Снять» кисть и ластик снимают свою пометку, не трогая другую.

const idle: AreaState = { status: "idle" };
const states = (patch: Partial<Record<MaskArea, AreaState>> = {}): Record<MaskArea, AreaState> => ({ sky: idle, ...patch });
const alpha = {} as CanvasImageSource;
const failure = (status: number, error: string) => new ApiRequestError(status, { error, message: "x" } as never);
const paint: BrushStroke = { mode: "paint", size: 0.1, points: [{ x: 0.5, y: 0.5 }] };

describe("что можно выделить", () => {
  it("доступна локальная область неба", () => {
    expect(brushAreaKinds(states())).toEqual(["sky"]);
  });

  it("области нет на картинке — пункта нет", () => {
    expect(brushAreaKinds(states({ sky: { status: "empty" } }))).toEqual([]);
  });

  it("выделение выключено на сервере — пункта нет; сбой с повтором — пункт остаётся", () => {
    const off: AreaState = { status: "error", ...areaMaskError(failure(503, "unavailable")) };
    const failed: AreaState = { status: "error", ...areaMaskError(failure(502, "mask_failed")) };
    expect(brushAreaKinds(states({ sky: off }))).toEqual([]);
    expect(brushAreaKinds(states({ sky: failed }))).toEqual(["sky"]);
  });
});

describe("что видит человек после нажатия", () => {
  it("пока считается — что именно ищем, с кругом ожидания", () => {
    expect(brushAreaStatus("sky", { status: "loading" })).toEqual({ text: "Ищу небо…", busy: true, retry: false });
  });

  it("готово — подсказка, как довести: лишнее снять, недостающее докрасить", () => {
    const ready: AreaState = { status: "ready", mask: { id: "m", area: "sky", status: "ready", share: 0.3, url: "u", width: 1, height: 1 } };
    const status = brushAreaStatus("sky", ready)!;
    expect(status).toMatchObject({ busy: false, retry: false });
    expect(status.text).toMatch(/«Снять»/);
    expect(brushAreaStatus("sky", ready, "erase")!.text).toMatch(/«Вернуть»/);
  });

  it("области нет — так и сказано, и что делать вручную тем же инструментом", () => {
    expect(brushAreaStatus("sky", { status: "empty" })).toEqual({ text: "Неба на этой картинке не нашлось. Закрасьте кистью, что изменить", busy: false, retry: false });
    expect(brushAreaStatus("sky", { status: "empty" }, "erase")!.text).toBe("Неба на этой картинке не нашлось. Сотрите ластиком, что убрать");
  });

  it("выделение недоступно — без «Повторить», с выходом про кисть, а не про градиенты редактора", () => {
    const off: AreaState = { status: "error", ...areaMaskError(failure(503, "unavailable")) };
    const status = brushAreaStatus("sky", off)!;
    expect(status.retry).toBe(false);
    expect(status.text).toMatch(/кистью/);
    expect(status.text).not.toMatch(/градиент/i);
  });

  it("сбой — с «Повторить»", () => {
    const failed: AreaState = { status: "error", ...areaMaskError(failure(502, "mask_failed")) };
    expect(brushAreaStatus("sky", failed)).toMatchObject({ retry: true, busy: false });
  });
});

describe("выделение — штрих текущего инструмента", () => {
  it("с кистью добавляет в «Изменить» и вырезает из «Убрать»; ластик поверх — снимает его часть", () => {
    const area = areaStroke("sky", "paint", alpha);
    expect(area).toMatchObject({ mode: "paint", area: { kind: "sky", alpha } });
    const erase: BrushStroke = { mode: "erase", size: 0.1, points: [{ x: 0.5, y: 0.5 }] };
    expect(zoneOps([paint, area, erase], "paint").map((o) => o.op)).toEqual(["add", "add", "cut"]);
    expect(zoneOps([area], "erase")).toEqual([{ stroke: area, op: "cut" }]);
  });

  it("с ластиком — что убрать", () => {
    const area = areaStroke("sky", "erase", alpha);
    expect(zoneOps([area], "erase")).toEqual([{ stroke: area, op: "add" }]);
  });

  it("в режиме «Снять» выделение снимает пометку своей зоны и не трогает другую", () => {
    const off = areaStroke("sky", "paint", alpha, true);
    expect(zoneOps([paint, off], "paint")).toEqual([
      { stroke: paint, op: "add" },
      { stroke: off, op: "cut" },
    ]);
    expect(zoneOps([off], "erase")).toEqual([]);
  });

  it("после запуска гаснет, как штрих", () => {
    const [spent] = spendZone([areaStroke("sky", "paint", alpha)], "paint");
    expect(spent).toMatchObject({ spent: true, area: { kind: "sky" } });
  });
});

describe("подчистка: «Снять» кистью и ластиком", () => {
  const erase: BrushStroke = { mode: "erase", size: 0.1, points: [{ x: 0.2, y: 0.2 }] };

  it("кисть в режиме «Снять» стирает красное, но не стирает картинку", () => {
    const off: BrushStroke = { mode: "paint", size: 0.05, points: [{ x: 0.5, y: 0.5 }], clear: true };
    expect(zoneOps([paint, erase, off], "paint").map((o) => o.op)).toEqual(["add", "cut", "cut"]);
    expect(zoneOps([paint, erase, off], "erase")).toEqual([
      { stroke: paint, op: "cut" },
      { stroke: erase, op: "add" },
    ]);
  });

  it("ластик в режиме «Снять» возвращает стёртое и не трогает красное", () => {
    const back: BrushStroke = { mode: "erase", size: 0.05, points: [{ x: 0.2, y: 0.2 }], clear: true };
    expect(zoneOps([paint, erase, back], "erase").map((o) => o.op)).toEqual(["cut", "add", "cut"]);
    expect(zoneOps([paint, erase, back], "paint").map((o) => o.op)).toEqual(["add", "cut"]);
  });

  it("после запуска снятое не мешает: отправленная зона и так погасла", () => {
    const off: BrushStroke = { mode: "paint", size: 0.05, points: [{ x: 0.5, y: 0.5 }], clear: true };
    const spent = spendZone([paint, off], "paint");
    expect(zoneOps(spent, "paint")).toEqual([]);
  });
});

describe("маска области → прозрачность", () => {
  // RGBA серой маски: белое — выделено.
  const gray = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255, 128, 128, 128, 255]);

  it("белое — непрозрачно, чёрное — прозрачно, цвет белый", () => {
    expect([...maskAlpha(gray, false)]).toEqual([255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 128]);
  });

  it("фон — маска объекта наоборот", () => {
    expect([...maskAlpha(gray, true)]).toEqual([255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 127]);
  });
});

describe("пока выделение не легло штрихом — правку не отправить", () => {
  const ready: AreaState = { status: "ready", mask: { id: "m", area: "sky", status: "ready", share: 0.3, url: "u", width: 1, height: 1 } };
  const pick = { applied: false, failed: false };

  it("считается или пришло, но ещё не легло — ждём", () => {
    expect(areaPending(pick, { status: "loading" })).toBe(true);
    expect(areaPending(pick, ready)).toBe(true);
  });

  it("легло, не нашлось, сбой или выбора нет — не ждём", () => {
    expect(areaPending({ applied: true, failed: false }, ready)).toBe(false);
    expect(areaPending({ applied: false, failed: true }, ready)).toBe(false);
    expect(areaPending(pick, { status: "empty" })).toBe(false);
    expect(areaPending(pick, { status: "error", ...areaMaskError(failure(502, "mask_failed")) })).toBe(false);
    expect(areaPending(null, ready)).toBe(false);
  });
});

describe("та же область второй раз подряд — второго штриха нет", () => {
  it("последний штрих — та же область тем же инструментом: штрихи те же", () => {
    const strokes = [paint, areaStroke("sky", "paint", alpha)];
    expect(withAreaStroke(strokes, areaStroke("sky", "paint", alpha))).toBe(strokes);
  });

  it("другой инструмент, «Снять» или уже отправлено — добавляется", () => {
    const strokes = [areaStroke("sky", "paint", alpha)];
    expect(withAreaStroke(strokes, areaStroke("sky", "erase", alpha))).toHaveLength(2);
    expect(withAreaStroke(strokes, areaStroke("sky", "paint", alpha, true))).toHaveLength(2);
    expect(withAreaStroke(spendZone(strokes, "paint"), areaStroke("sky", "paint", alpha))).toHaveLength(2);
    expect(withAreaStroke([...strokes, paint], areaStroke("sky", "paint", alpha))).toHaveLength(3);
  });
});
