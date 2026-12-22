import { describe, expect, it } from "vitest";
import { createPacingQueue } from "@server/providers/elevenlabs-mcp/pacing-queue";

// Строгая сериализация запросов на один MCP-набор ключей (maxInFlight = 1) и естественная пауза между submit.

describe("PacingQueue: строгая очередь с живой паузой", () => {
  it("при 5 параллельных запусках от разных пользователей одновременно в полёте строго 1 вызов (maxInFlight === 1)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: number[] = [];

    const queue = createPacingQueue({
      submitGapMinMs: 0,
      submitGapMaxMs: 0,
      pollGapMinMs: 0,
      pollGapMaxMs: 0,
    });

    const runs = [1, 2, 3, 4, 5].map((userNum) =>
      queue.run("submit", async () => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        expect(queue.inFlight()).toBe(1);
        order.push(userNum);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;
        return `done-${userNum}`;
      }),
    );

    const results = await Promise.all(runs);
    expect(maxInFlight).toBe(1);
    expect(inFlight).toBe(0);
    expect(queue.inFlight()).toBe(0);
    expect(queue.pending()).toBe(0);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(results).toEqual(["done-1", "done-2", "done-3", "done-4", "done-5"]);
  });

  it("выдерживает случайную естественную паузу между последовательными submit в пределах [min, max]", async () => {
    let virtualNow = 1_000;
    const sleeps: number[] = [];
    const startTimes: number[] = [];
    // Детерминированные значения random: 0 → min, 0.5 → середина, 1 → max
    const randoms = [0, 0.5, 1];
    let randIdx = 0;

    const queue = createPacingQueue({
      submitGapMinMs: 2_500,
      submitGapMaxMs: 5_000,
      pollGapMinMs: 0,
      pollGapMaxMs: 0,
      now: () => virtualNow,
      random: () => randoms[randIdx++ % randoms.length]!,
      sleep: async (ms) => {
        sleeps.push(ms);
        virtualNow += ms;
      },
    });

    await Promise.all(
      [1, 2, 3, 4].map((i) =>
        queue.run("submit", async () => {
          startTimes.push(virtualNow);
          // Имитируем время выполнения самого запроса (100 мс)
          virtualNow += 100;
          return i;
        }),
      ),
    );

    // Первый submit стартует сразу, остальные — после паузы 2500, 3750, 5000 мс после окончания предыдущего
    expect(sleeps).toEqual([2_500, 3_750, 5_000]);
    expect(startTimes).toEqual([1_000, 3_600, 7_450, 12_550]);
  });

  it("не добавляет лишнюю паузу, если между submit уже прошло достаточно времени", async () => {
    let virtualNow = 10_000;
    const sleeps: number[] = [];

    const queue = createPacingQueue({
      submitGapMinMs: 2_500,
      submitGapMaxMs: 5_000,
      now: () => virtualNow,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
        virtualNow += ms;
      },
    });

    await queue.run("submit", async () => {
      virtualNow += 200;
    });
    // Прошло 10 секунд простоя
    virtualNow += 10_000;
    await queue.run("submit", async () => {
      virtualNow += 200;
    });

    expect(sleeps).toEqual([]);
  });

  it("poll идёт через ту же очередь по одному, не пересекаясь с submit, и соблюдает безопасный интервал", async () => {
    let virtualNow = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const timeline: Array<{ kind: string; at: number }> = [];
    const sleeps: number[] = [];

    const queue = createPacingQueue({
      submitGapMinMs: 2_500,
      submitGapMaxMs: 2_500,
      pollGapMinMs: 400,
      pollGapMaxMs: 400,
      now: () => virtualNow,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        virtualNow += ms;
      },
    });

    await Promise.all([
      queue.run("submit", async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        timeline.push({ kind: "submit-1", at: virtualNow });
        virtualNow += 50;
        inFlight--;
      }),
      queue.run("poll", async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        timeline.push({ kind: "poll-1", at: virtualNow });
        virtualNow += 20;
        inFlight--;
      }),
      queue.run("poll", async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        timeline.push({ kind: "poll-2", at: virtualNow });
        virtualNow += 20;
        inFlight--;
      }),
    ]);

    expect(maxInFlight).toBe(1);
    expect(timeline.map((t) => t.kind)).toEqual(["submit-1", "poll-1", "poll-2"]);
    // Между poll-1 (закончился в 70) и poll-2 выдержан интервал 400 мс
    expect(timeline[2]!.at - (timeline[1]!.at + 20)).toBe(400);
    expect(sleeps).toContain(400);
  });

  it("ошибка в одном вызове не блокирует и не ломает последующие задачи в очереди", async () => {
    const queue = createPacingQueue({ submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 });
    const first = queue.run("submit", async () => {
      throw new Error("boom");
    });
    const second = queue.run("submit", async () => "ok");

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("ok");
    await queue.drain();
    expect(queue.inFlight()).toBe(0);
    expect(queue.pending()).toBe(0);
  });

  it("продлевает touch() периодическим таймером на всём протяжении выполнения work(), а после завершения останавливает его", async () => {
    let touches = 0;
    const queue = createPacingQueue({
      submitGapMinMs: 0,
      submitGapMaxMs: 0,
      pollGapMinMs: 0,
      pollGapMaxMs: 0,
      waitTouchIntervalMs: 15,
    });

    await queue.run(
      "submit",
      async () => {
        await new Promise((r) => setTimeout(r, 70));
      },
      { touch: () => { touches += 1; } },
    );

    const afterWork = touches;
    // 1 раз при входе + минимум 2 тика таймера во время долгой работы work()
    expect(afterWork).toBeGreaterThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 45));
    expect(touches).toBe(afterWork);
  });
});
