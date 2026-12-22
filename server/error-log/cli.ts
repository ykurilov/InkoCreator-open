import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { JOURNAL_FILE } from "./journal.ts";
import type { ErrorRecord } from "./record.ts";
import { formatReport, groupErrors, parseJournal } from "./report.ts";

// Команда дежурного (docs/error-log.md): ошибки за последние N часов по видам, с числом и последним примером.
//   node --import tsx server/error-log/cli.ts [--hours 5] [--dir /data/logs] [--json]

const { values } = parseArgs({
  options: {
    hours: { type: "string", default: "5" },
    dir: { type: "string", default: process.env.ERROR_LOG_DIR ?? "/data/logs" },
    json: { type: "boolean", default: false },
  },
});

const hours = Number(values.hours);
if (!Number.isFinite(hours) || hours <= 0) throw new Error(`--hours: нужно положительное число, а не ${values.hours}`);
const since = new Date(Date.now() - hours * 3_600_000);
const sinceDay = since.toISOString().slice(0, 10);

const records: ErrorRecord[] = [];
for (const name of readdirSync(values.dir).sort()) {
  const day = JOURNAL_FILE.exec(name)?.[1];
  if (day && day >= sinceDay) records.push(...parseJournal(readFileSync(join(values.dir, name), "utf8")));
}

const groups = groupErrors(records, { since });
process.stdout.write(
  values.json ? `${JSON.stringify({ since: since.toISOString(), hours, groups }, null, 2)}\n` : `${formatReport(groups, { since, hours })}\n`,
);
