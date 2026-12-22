// Группировка и текстовый отчёт журнала ошибок.
import type { ErrorRecord } from "./record.ts";

export type ErrorGroup = {
  event: string; level: ErrorRecord["level"]; where: string; pattern: string;
  count: number; users: number; first: string; last: string; money: boolean; example: ErrorRecord;
};

export function parseJournal(text: string): ErrorRecord[] {
  const records: ErrorRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as ErrorRecord;
      if (r && typeof r.event === "string" && typeof r.time === "string") records.push(r);
    } catch {}
  }
  return records;
}

export const messagePattern = (message: string) =>
  message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\d+(\.\d+)?/g, "#")
    .slice(0, 200);

const severity = (level: ErrorRecord["level"]) => (level === "error" ? 0 : level === "warn" ? 1 : 2);

export function groupErrors(records: ErrorRecord[], options: { since: Date }): ErrorGroup[] {
  const since = options.since.toISOString();
  const groups = new Map<string, ErrorGroup & { userIds: Set<string> }>();
  for (const r of records) {
    if (r.time < since) continue;
    const where = r.route ?? r.module ?? "", pattern = messagePattern(r.message ?? "");
    const key = `${r.event}\u0000${where}\u0000${pattern}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { event: r.event, level: r.level, where, pattern, count: 0, users: 0, first: r.time, last: r.time, money: false, example: r, userIds: new Set() }));
    g.count += 1;
    if (severity(r.level) < severity(g.level)) g.level = r.level;
    if (r.money) g.money = true;
    if (r.userId) g.userIds.add(r.userId);
    if (r.time < g.first) g.first = r.time;
    if (r.time >= g.last) { g.last = r.time; g.example = r; }
  }
  return [...groups.values()]
    .map(({ userIds, ...g }) => ({ ...g, users: userIds.size }))
    .sort((a, b) => Number(b.money) - Number(a.money) || severity(a.level) - severity(b.level) || b.count - a.count || b.last.localeCompare(a.last));
}

const groupLines = (g: ErrorGroup, n: number) => [
  `${n}. [${[g.money ? "ДЕНЬГИ" : null, g.level.toUpperCase()].filter(Boolean).join(" ")}] ${g.event} ×${g.count}${g.where ? ` — ${g.where}` : ""} — людей: ${g.users} — первая ${g.first}, последняя ${g.last}`,
  `   текст: ${g.pattern}`,
  `   пример: ${JSON.stringify(g.example)}`,
  "",
];

export function formatReport(groups: ErrorGroup[], options: { since: Date; hours: number }): string {
  const header = `Журнал ошибок за последние ${options.hours} ч (с ${options.since.toISOString()})`;
  const problems = groups.filter((g) => g.level !== "info"), notes = groups.filter((g) => g.level === "info");
  const lines: string[] = [];
  if (!problems.length) lines.push(`${header}\nОшибок нет.`);
  else {
    lines.push(`${header}: видов — ${problems.length}, записей — ${problems.reduce((s, g) => s + g.count, 0)}`, "");
    problems.forEach((g, i) => lines.push(...groupLines(g, i + 1)));
  }
  if (notes.length) {
    lines.push("", `Сведения, не поломки: видов — ${notes.length}, записей — ${notes.reduce((s, g) => s + g.count, 0)}`, "");
    notes.forEach((g, i) => lines.push(...groupLines(g, i + 1)));
  }
  return lines.join("\n");
}
