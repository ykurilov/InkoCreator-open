const MSK_OFFSET_MS = 3 * 3_600_000;
const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const NUMBER = /^-?\d+(,\d+)?$/;
const FORMULA_START = /^[=+\-@\t\r]/;

export type CsvCell = string | number | null;
export const moscowDay = (at: Date): string => new Date(at.getTime() + MSK_OFFSET_MS).toISOString().slice(0, 10);

function cell(value: CsvCell): string {
  if (value === null) return "";
  let text = String(value);
  if (FORMULA_START.test(text) && !NUMBER.test(text)) text = `'${text}`;
  return /[";\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvFile(header: string[], rows: CsvCell[][]): Uint8Array<ArrayBuffer> {
  const body = new TextEncoder().encode([header, ...rows].map((row) => `${row.map(cell).join(";")}\r\n`).join(""));
  const file = new Uint8Array(BOM.length + body.length);
  file.set(BOM);
  file.set(body, BOM.length);
  return file;
}

export function moscowDateTime(at: Date | null): string {
  if (!at) return "";
  const [y, m, d] = moscowDay(at).split("-");
  return `${d}.${m}.${y} ${new Date(at.getTime() + MSK_OFFSET_MS).toISOString().slice(11, 16)}`;
}

export function csvResponse(file: Uint8Array<ArrayBuffer>, asciiName: string, russianName: string): Response {
  return new Response(file, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${asciiName}.csv"; filename*=UTF-8''${encodeURIComponent(russianName)}.csv`,
      "cache-control": "no-store",
    },
  });
}
