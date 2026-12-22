import { describe, expect, it } from "vitest";
import type { ErrorRecord } from "@server/error-log/record";
import { formatReport, groupErrors, parseJournal } from "@server/error-log/report";

// Команда дежурного: ошибки за N часов, сгруппированные по виду, с числом и последним примером.

const rec = (over: Partial<ErrorRecord>): ErrorRecord => ({
  time: "2026-11-04T09:00:00.000Z",
  level: "error",
  event: "generation.submit_failed",
  message: "HTTP 502",
  ...over,
});

const since = new Date("2026-11-04T05:00:00.000Z");

describe("группировка ошибок", () => {
  it("одинаковые по событию, месту и тексту (без чисел и id) — одна группа с числом, людьми и последним примером", () => {
    const groups = groupErrors(
      [
        rec({ time: "2026-11-04T06:00:00.000Z", message: "generation 0198a3c2-7d4e-7f00-8a1b-2c3d4e5f6a7b: HTTP 502", userId: "u1" }),
        rec({ time: "2026-11-04T08:00:00.000Z", message: "generation 0198a3c2-7d4e-7f00-8a1b-aaaaaaaaaaaa: HTTP 503", userId: "u2", requestId: "last" }),
        rec({ time: "2026-11-04T07:00:00.000Z", message: "generation 0198a3c2-7d4e-7f00-8a1b-bbbbbbbbbbbb: HTTP 502", userId: "u1" }),
      ],
      { since },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      event: "generation.submit_failed",
      level: "error",
      count: 3,
      users: 2,
      first: "2026-11-04T06:00:00.000Z",
      last: "2026-11-04T08:00:00.000Z",
      money: false,
    });
    expect(groups[0]!.example.requestId).toBe("last");
  });

  it("разные события и места — разные группы; старше окна — не считаются", () => {
    const groups = groupErrors(
      [
        rec({ event: "a.one" }),
        rec({ event: "a.one", route: "GET /api/feed" }),
        rec({ event: "b.two" }),
        rec({ event: "b.two", time: "2026-11-04T04:59:59.000Z" }),
      ],
      { since },
    );
    expect(groups).toHaveLength(3);
    expect(groups.find((g) => g.event === "b.two")!.count).toBe(1);
  });

  it("сначала деньги, потом ошибки раньше предупреждений, потом чаще", () => {
    const groups = groupErrors(
      [
        rec({ event: "w.many", level: "warn" }),
        rec({ event: "w.many", level: "warn" }),
        rec({ event: "w.many", level: "warn" }),
        rec({ event: "e.often" }),
        rec({ event: "e.often" }),
        rec({ event: "e.once" }),
        rec({ event: "m.money", money: true }),
      ],
      { since },
    );
    expect(groups.map((g) => g.event)).toEqual(["m.money", "e.often", "e.once", "w.many"]);
    expect(groups[0]!.money).toBe(true);
  });

  it("сведения (info) — после предупреждений, отдельным разделом; в число поломок они не входят", () => {
    const groups = groupErrors(
      [
        rec({ event: "i.often", level: "info" }),
        rec({ event: "i.often", level: "info" }),
        rec({ event: "i.often", level: "info" }),
        rec({ event: "w.once", level: "warn" }),
        rec({ event: "e.once" }),
      ],
      { since },
    );
    expect(groups.map((g) => g.event)).toEqual(["e.once", "w.once", "i.often"]);
    const text = formatReport(groups, { since, hours: 5 });
    expect(text).toContain("видов — 2, записей — 2");
    expect(text).toContain("Сведения, не поломки");
    expect(text.indexOf("Сведения, не поломки")).toBeGreaterThan(text.indexOf("w.once"));
    expect(text.slice(text.indexOf("Сведения, не поломки"))).toContain("i.often ×3");
    expect(text.slice(0, text.indexOf("Сведения, не поломки"))).not.toContain("i.often");
  });

  it("одни сведения — «Ошибок нет», а сведения под ним", () => {
    const text = formatReport(groupErrors([rec({ event: "i.only", level: "info" })], { since }), { since, hours: 5 });
    expect(text).toContain("Ошибок нет");
    expect(text).toContain("i.only ×1");
  });

  it("журнал читается построчно; битые и пустые строки пропускаются", () => {
    const text = [JSON.stringify(rec({ event: "a.b" })), "", "{оборванная", JSON.stringify(rec({ event: "c.d" }))].join("\n");
    expect(parseJournal(text).map((r) => r.event)).toEqual(["a.b", "c.d"]);
  });

  it("отчёт: строка на группу с числом и временем, пример — целой записью", () => {
    const groups = groupErrors([rec({ event: "m.money", money: true, userId: "u1" }), rec({ event: "m.money", money: true })], { since });
    const text = formatReport(groups, { since, hours: 5 });
    expect(text).toContain("m.money");
    expect(text).toContain("×2");
    expect(text).toContain("ДЕНЬГИ");
    expect(text).toContain('"event":"m.money"');
    expect(formatReport([], { since, hours: 5 })).toContain("Ошибок нет");
  });
});

// Подстраховка Pika (specs/011-pika-fallback): предохранители живут в памяти копий, отчёт узнаёт их по журналу.
