import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createJournal } from "@server/error-log/journal";
import type { ErrorRecord } from "@server/error-log/record";
import { createManualClock } from "../helpers/timers";

// Файлы журнала: у копии (синей или зелёной) свой файл на день, отчёты страницы — в отдельном файле со своим потолком,
// хранение 14 дней, общий потолок папки, «деньги» не теряются, запись не блокирует сервер.

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "error-log-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const rec = (event: string, over: Partial<ErrorRecord> = {}): ErrorRecord => ({ time: "t", level: "error", event, message: "m", ...over });
const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as ErrorRecord);
const day = "2026-11-04";

describe("файлы журнала", () => {
  it("пишет строку JSON в файл дня этой копии; новый день — новый файл", async () => {
    const dir = tempDir();
    const clock = createManualClock(new Date("2026-11-04T23:59:00Z"));
    const journal = createJournal({ dir, instance: "blue", clock });
    journal.write(rec("a.one"));
    clock.advance(120_000);
    journal.write(rec("a.two"));
    await journal.flush();
    expect(readdirSync(dir).sort()).toEqual(["2026-11-04.blue.jsonl", "2026-11-05.blue.jsonl"]);
    expect(lines(join(dir, "2026-11-04.blue.jsonl"))[0]!.event).toBe("a.one");
  });

  it("запись не блокирует: в файл попадает после flush; flushSync сбрасывает сразу", async () => {
    const dir = tempDir();
    const journal = createJournal({ dir, instance: "blue", clock: createManualClock(new Date(`${day}T10:00:00Z`)) });
    journal.write(rec("a.async"));
    expect(existsSync(join(dir, `${day}.blue.jsonl`))).toBe(false);
    await journal.flush();
    expect(lines(join(dir, `${day}.blue.jsonl`)).map((r) => r.event)).toEqual(["a.async"]);
    journal.write(rec("a.crash"));
    journal.flushSync();
    expect(lines(join(dir, `${day}.blue.jsonl`)).map((r) => r.event)).toEqual(["a.async", "a.crash"]);
    await journal.flush();
    expect(lines(join(dir, `${day}.blue.jsonl`))).toHaveLength(2);
  });

  it("хранит ровно 14 дней: сегодня и 13 прошлых; чужие файлы не трогает", async () => {
    const dir = tempDir();
    for (const old of ["2026-10-20", "2026-10-21", "2026-10-22"]) writeFileSync(join(dir, `${old}.green.jsonl`), "{}\n");
    writeFileSync(join(dir, "notes.txt"), "x");
    const journal = createJournal({ dir, instance: "blue", clock: createManualClock(new Date(`${day}T10:00:00Z`)) });
    journal.write(rec("a.b"));
    await journal.flush();
    expect(readdirSync(dir).sort()).toEqual(["2026-10-22.green.jsonl", `${day}.blue.jsonl`, "notes.txt"]);
  });

  it("сбой удаления старого файла не мешает ни уборке остальных, ни записи", async () => {
    const dir = tempDir();
    // Каталог с именем файла журнала: unlink на нём падает.
    mkdirSync(join(dir, "2026-10-01.blue.jsonl"));
    writeFileSync(join(dir, "2026-10-02.blue.jsonl"), "{}\n");
    const journal = createJournal({ dir, instance: "blue", clock: createManualClock(new Date(`${day}T10:00:00Z`)) });
    journal.write(rec("a.one"));
    await journal.flush();
    journal.write(rec("a.two"));
    await journal.flush();
    expect(readdirSync(dir).sort()).toEqual(["2026-10-01.blue.jsonl", `${day}.blue.jsonl`]);
    expect(lines(join(dir, `${day}.blue.jsonl`))).toHaveLength(2);
  });

  it("день упёрся в потолок — одна пометка, дальше молчит; «деньги» пишутся всё равно", async () => {
    const dir = tempDir();
    const clock = createManualClock(new Date(`${day}T10:00:00Z`));
    const journal = createJournal({ dir, instance: "blue", clock, maxBytesPerDay: 400 });
    for (let i = 0; i < 50; i++) journal.write(rec(`e.n${i}`));
    journal.write(rec("m.money", { money: true }));
    await journal.flush();
    const file = join(dir, `${day}.blue.jsonl`);
    const events = lines(file).map((r) => r.event);
    expect(events.filter((e) => e === "error_log.day_full")).toHaveLength(1);
    expect(events.at(-1)).toBe("m.money");
    expect(statSync(file).size).toBeLessThan(700);
    clock.advance(86_400_000);
    journal.write(rec("e.next"));
    await journal.flush();
    expect(readFileSync(join(dir, "2026-11-05.blue.jsonl"), "utf8")).toContain("e.next");
  });

  it("отчёты страницы — в своём файле со своим потолком и не вытесняют серверные", async () => {
    const dir = tempDir();
    const journal = createJournal({
      dir,
      instance: "blue",
      clock: createManualClock(new Date(`${day}T10:00:00Z`)),
      maxBytesPerDay: 2000,
      maxBrowserBytesPerDay: 300,
    });
    for (let i = 0; i < 100; i++) journal.write(rec("browser.unhandled", { module: "browser" }));
    journal.write(rec("server.after"));
    await journal.flush();
    expect(lines(join(dir, `${day}.blue.jsonl`)).map((r) => r.event)).toEqual(["server.after"]);
    const browser = lines(join(dir, `${day}.blue.browser.jsonl`));
    expect(browser.at(-1)!.event).toBe("error_log.day_full");
    expect(browser.length).toBeLessThan(10);
  });

  it("общий потолок папки: сначала удаляются самые старые файлы, потом — молчание, кроме «денег»", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "2026-11-01.green.jsonl"), "x".repeat(600));
    writeFileSync(join(dir, "2026-11-02.green.jsonl"), "x".repeat(600));
    const journal = createJournal({ dir, instance: "blue", clock: createManualClock(new Date(`${day}T10:00:00Z`)), maxFolderBytes: 1000 });
    journal.write(rec("a.first"));
    await journal.flush();
    expect(readdirSync(dir).sort()).toEqual(["2026-11-02.green.jsonl", `${day}.blue.jsonl`]);
    for (let i = 0; i < 40; i++) journal.write(rec(`e.n${i}`));
    journal.write(rec("m.money", { money: true }));
    await journal.flush();
    const total = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
    expect(total).toBeLessThan(1400);
    expect(lines(join(dir, `${day}.blue.jsonl`)).at(-1)!.event).toBe("m.money");
  });

  it("после перезапуска копия дописывает тот же файл и учитывает его размер", async () => {
    const dir = tempDir();
    const clock = createManualClock(new Date(`${day}T10:00:00Z`));
    const first = createJournal({ dir, instance: "blue", clock, maxBytesPerDay: 150 });
    first.write(rec("before"));
    await first.flush();
    const second = createJournal({ dir, instance: "blue", clock, maxBytesPerDay: 150 });
    second.write(rec("after"));
    second.write(rec("over"));
    await second.flush();
    expect(lines(join(dir, `${day}.blue.jsonl`)).map((r) => r.event)).toEqual(["before", "after", "error_log.day_full"]);
  });

  it("папки нет — создаётся; запись не удалась — исключение не вылетает", async () => {
    const dir = join(tempDir(), "nested", "logs");
    const journal = createJournal({ dir, instance: "blue", clock: createManualClock() });
    journal.write(rec("a.b"));
    await journal.flush();
    expect(readdirSync(dir)).toHaveLength(1);
    // Папка внутри обычного файла: создать её нельзя ни под каким пользователем.
    // Не /proc: там рекурсивный mkdir у части версий Node зацикливается и вешает весь прогон.
    const blocker = join(tempDir(), "file");
    writeFileSync(blocker, "x");
    const broken = createJournal({ dir: join(blocker, "logs"), instance: "blue", clock: createManualClock() });
    expect(() => broken.write(rec("a.b"))).not.toThrow();
    await expect(broken.flush()).resolves.toBeUndefined();
    expect(() => broken.flushSync()).not.toThrow();
  });
});
