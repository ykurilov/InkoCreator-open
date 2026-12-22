import type { ByteRange, FileRange } from "./storage.ts";

export type RangeRequest = { kind: "whole" } | { kind: "unsatisfiable" } | { kind: "partial"; range: FileRange };

export function parseRangeHeader(header: string | undefined): ByteRange | undefined {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  const first = m[1] === "" ? null : Number(m[1]);
  const last = m[2] === "" ? null : Number(m[2]);
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return undefined;
  if (first === null) return { suffix: last! };
  if (last !== null && last < first) return undefined;
  return last === null ? { start: first } : { start: first, end: last };
}

export function resolveRange(range: ByteRange | undefined, size: number): RangeRequest {
  if (!range) return { kind: "whole" };
  if ("suffix" in range) {
    if (range.suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", range: { start: Math.max(0, size - range.suffix), end: size - 1 } };
  }
  if (range.start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", range: { start: range.start, end: range.end === undefined ? size - 1 : Math.min(range.end, size - 1) } };
}
