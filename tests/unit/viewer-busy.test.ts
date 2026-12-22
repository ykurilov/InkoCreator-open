import { describe, expect, it } from "vitest";
import { busyActionOf, busyButton, finishBusy, startBusy } from "@/features/viewer/busy";

// Занятость «Повторить» и «Как референс» — у своей работы: листание её не переносит, второе действие ждёт первого.

describe("занятость действий просмотра", () => {
  it("пока идёт одно действие работы, второе у неё не начинается", () => {
    const busy = startBusy({}, "a", "reference");
    expect(busy).not.toBeNull();
    expect(startBusy(busy!, "a", "repeat")).toBeNull();
    expect(busyActionOf(busy!, "a")).toBe("reference");
  });

  it("при листании занятость остаётся у своей работы, соседняя свободна", () => {
    const busy = startBusy({}, "a", "reference")!;
    expect(busyActionOf(busy, "b")).toBeNull();
    const both = startBusy(busy, "b", "repeat")!;
    expect(busyActionOf(both, "b")).toBe("repeat");
    expect(busyActionOf(finishBusy(both, "a"), "a")).toBeNull();
    expect(busyActionOf(finishBusy(both, "a"), "b")).toBe("repeat");
  });

  it("кадры и «Продолжить» тоже занимают работу: пока запрос в пути, своя кнопка крутится, остальные ждут", () => {
    const busy = startBusy({}, "a", "first")!;
    expect(startBusy(busy, "a", "first")).toBeNull();
    expect(busyButton(busyActionOf(busy, "a"), "first")).toEqual({ loading: true, disabled: false });
    expect(busyButton(busyActionOf(busy, "a"), "last")).toEqual({ loading: false, disabled: true });
    expect(busyButton(busyActionOf(busy, "a"), "reference")).toEqual({ loading: false, disabled: true });
    expect(busyButton(null, "continue")).toEqual({ loading: false, disabled: false });
    expect(busyButton(null, "continue", true)).toEqual({ loading: false, disabled: true });
  });
});
