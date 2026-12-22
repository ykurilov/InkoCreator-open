import { describe, expect, it } from "vitest";
import { canArriveLate, canTransition, finalStatus, isFinal, statusOfVariants, type GenerationStatus } from "@server/generation/state";

const ALL: GenerationStatus[] = ["queued", "submitting", "running", "completed", "partial", "failed"];

describe("статусы генерации", () => {
  it("разрешены только переходы по схеме data-model.md", () => {
    const allowed = new Set([
      "queued→submitting",
      // Срок вышел, пока провайдер просил подождать с отправкой.
      "queued→failed",
      "submitting→running",
      "submitting→failed",
      // Сетевой сбой при отправке: задача возвращается в очередь только после проверки, что Runware её не знает.
      "submitting→queued",
      "running→completed",
      "running→partial",
      "running→failed",
      // Задача у Runware упала с его стороны: генерация уходит в Pika и снова в очередь (режим auto).
      "running→queued",
    ]);
    for (const from of ALL) {
      for (const to of ALL) {
        expect(canTransition(from, to), `${from}→${to}`).toBe(allowed.has(`${from}→${to}`));
      }
    }
  });

  it("конечные статусы не меняются", () => {
    for (const status of ["completed", "partial", "failed"] as const) {
      expect(isFinal(status)).toBe(true);
      for (const to of ALL) expect(canTransition(status, to)).toBe(false);
    }
    for (const status of ["queued", "submitting", "running"] as const) expect(isFinal(status)).toBe(false);
  });

  it("итог считается по числу полученных вариантов", () => {
    expect(finalStatus(4, 4)).toBe("completed");
    expect(finalStatus(1, 1)).toBe("completed");
    expect(finalStatus(3, 4)).toBe("partial");
    expect(finalStatus(1, 2)).toBe("partial");
    expect(finalStatus(0, 2)).toBe("failed");
    expect(finalStatus(0, 1)).toBe("failed");
  });
});

describe("поздний приход видео (data-model.md «Поздний приход видео»)", () => {
  const now = new Date("2026-10-31T12:00:00Z");
  const inWindow = new Date(now.getTime() + 60_000);
  const windowOver = new Date(now.getTime() - 1);

  it("failed → ready только для failed: timeout, пока не вышло окно", () => {
    expect(canArriveLate({ status: "failed", failureCode: "timeout" }, inWindow, now)).toBe(true);
    expect(canArriveLate({ status: "failed", failureCode: "timeout" }, windowOver, now)).toBe(false);
    expect(canArriveLate({ status: "failed", failureCode: "timeout" }, now, now)).toBe(false);
    expect(canArriveLate({ status: "failed", failureCode: "timeout" }, null, now)).toBe(false);
    for (const code of ["content_rejected", "provider_unavailable", "invalid_request", "unknown", null]) {
      expect(canArriveLate({ status: "failed", failureCode: code }, inWindow, now), String(code)).toBe(false);
    }
    expect(canArriveLate({ status: "ready", failureCode: null }, inWindow, now)).toBe(false);
    expect(canArriveLate({ status: "pending", failureCode: null }, inWindow, now)).toBe(false);
  });

  it("итоговый статус пересчитывается по вариантам; пока есть pending — итога нет", () => {
    expect(statusOfVariants([{ status: "ready" }, { status: "ready" }])).toBe("completed");
    expect(statusOfVariants([{ status: "ready" }, { status: "failed" }])).toBe("partial");
    expect(statusOfVariants([{ status: "failed" }, { status: "failed" }])).toBe("failed");
    expect(statusOfVariants([{ status: "ready" }, { status: "pending" }])).toBeNull();
    // После позднего прихода: было failed, стало partial, затем completed.
    expect(statusOfVariants([{ status: "ready" }, { status: "failed" }, { status: "failed" }])).toBe("partial");
    expect(statusOfVariants([{ status: "ready" }, { status: "ready" }, { status: "ready" }])).toBe("completed");
  });
});
