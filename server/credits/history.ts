// История операций по кредитам (для админки и для самого клиента).
import { and, desc, eq, getTableColumns, lt, sql } from "drizzle-orm";
import type { CreditHistoryPageDto } from "@shared/api/credits";
import { ACTUAL_COST_REFUND, EXPIRED_CREDITS_NO_REFUND, EXPIRED_CREDITS_PARTIAL_REFUND, failureMessage } from "@shared/failures";
import type { Db } from "../db/client.ts";
import { creditOperations, generations } from "../db/schema.ts";
import type { CreditOperation } from "./operations.ts";

const ACTUAL_COST_TITLE = "Возврат разницы: списано по факту";

type HistoryRow = CreditOperation & {
  generationKind: "image" | "video" | null;
  generationStatus: (typeof generations.$inferSelect)["status"] | null;
  generationErrorCode: string | null;
  generationCount: number | null;
  pricePerImage: number | null;
  priceTotal: number | null;
  hadExpiringCharge: boolean;
  sumErrorRefunds: number;
  minErrorRefund: number | null;
  failedResultsCount: number;
};

function refundFailureOptions(
  row: Pick<HistoryRow, "amount" | "pricePerImage" | "priceTotal" | "hadExpiringCharge">,
): { partialExpired?: boolean } | undefined {
  if (!row.hadExpiringCharge) return undefined;
  if (row.pricePerImage !== null && row.pricePerImage > 0) {
    if (row.amount > 0 && row.amount < row.pricePerImage) return { partialExpired: true };
    return undefined;
  }
  if (row.priceTotal !== null && row.priceTotal > 0 && row.amount > 0 && row.amount < row.priceTotal) {
    return { partialExpired: true };
  }
  return undefined;
}

const refundNote = (
  row: Pick<HistoryRow, "reason" | "generationKind" | "amount" | "pricePerImage" | "priceTotal" | "hadExpiringCharge">,
) =>
  row.reason === null || row.reason === ACTUAL_COST_REFUND
    ? null
    : failureMessage(row.reason, row.generationKind ?? "image", refundFailureOptions(row));

function chargeExpiredNote(
  row: Pick<
    HistoryRow,
    | "kind"
    | "generationStatus"
    | "generationErrorCode"
    | "generationKind"
    | "expiringAmount"
    | "pricePerImage"
    | "priceTotal"
    | "sumErrorRefunds"
    | "minErrorRefund"
    | "failedResultsCount"
  >,
): string | null {
  if (row.kind !== "charge" || row.expiringAmount >= 0) return null;
  const expectedRefund =
    row.generationStatus === "failed"
      ? (row.priceTotal ?? 0)
      : row.generationStatus === "partial" && row.pricePerImage !== null && row.pricePerImage > 0
        ? row.failedResultsCount > 0
          ? row.failedResultsCount * row.pricePerImage
          : row.sumErrorRefunds < row.pricePerImage
            ? row.pricePerImage
            : 0
        : 0;
  if (expectedRefund <= 0) return null;
  if (row.sumErrorRefunds === 0) {
    return row.generationErrorCode
      ? failureMessage(row.generationErrorCode, row.generationKind ?? "image", { refunded: 0 })
      : EXPIRED_CREDITS_NO_REFUND;
  }
  const hasSmallRefund =
    row.pricePerImage !== null &&
    row.pricePerImage > 0 &&
    row.minErrorRefund !== null &&
    row.minErrorRefund < row.pricePerImage;
  if (row.sumErrorRefunds < expectedRefund && !hasSmallRefund) {
    return row.generationErrorCode
      ? failureMessage(row.generationErrorCode, row.generationKind ?? "image", { partialExpired: true })
      : EXPIRED_CREDITS_PARTIAL_REFUND;
  }
  return null;
}

const selectOps = (db: Db, userId: string, page: { cursor?: string; limit: number }) =>
  db.select({
    ...getTableColumns(creditOperations),
    generationKind: generations.kind,
    generationStatus: generations.status,
    generationErrorCode: generations.errorCode,
    generationCount: generations.count,
    pricePerImage: generations.pricePerImage,
    priceTotal: generations.priceTotal,
    hadExpiringCharge: sql<boolean>`CASE
      WHEN ${creditOperations.kind} = 'refund' AND ${creditOperations.generationId} IS NOT NULL
      THEN EXISTS (SELECT 1 FROM credit_operations ch WHERE ch.generation_id = ${creditOperations.generationId} AND ch.kind = 'charge' AND ch.expiring_amount < 0)
      ELSE false
    END`,
    sumErrorRefunds: sql<number>`CASE
      WHEN ${creditOperations.kind} = 'charge' AND ${creditOperations.generationId} IS NOT NULL
      THEN COALESCE((SELECT SUM(rf.amount) FROM credit_operations rf WHERE rf.generation_id = ${creditOperations.generationId} AND rf.kind = 'refund' AND rf.reason IS DISTINCT FROM ${ACTUAL_COST_REFUND}), 0)::int
      ELSE 0
    END`,
    minErrorRefund: sql<number | null>`CASE
      WHEN ${creditOperations.kind} = 'charge' AND ${creditOperations.generationId} IS NOT NULL
      THEN (SELECT MIN(rf.amount)::int FROM credit_operations rf WHERE rf.generation_id = ${creditOperations.generationId} AND rf.kind = 'refund' AND rf.reason IS DISTINCT FROM ${ACTUAL_COST_REFUND})
      ELSE NULL
    END`,
    failedResultsCount: sql<number>`CASE
      WHEN ${creditOperations.kind} = 'charge' AND ${creditOperations.generationId} IS NOT NULL
      THEN COALESCE((SELECT COUNT(*) FROM results r WHERE r.generation_id = ${creditOperations.generationId} AND r.status = 'failed'), 0)::int
      ELSE 0
    END`,
  })
    .from(creditOperations)
    .leftJoin(generations, eq(generations.id, creditOperations.generationId))
    .where(and(eq(creditOperations.userId, userId), page.cursor ? lt(creditOperations.id, page.cursor) : undefined))
    .orderBy(desc(creditOperations.id))
    .limit(page.limit + 1);

export async function listOperations(db: Db, userId: string, page: { cursor?: string; limit: number }): Promise<{ items: CreditOperation[]; nextCursor: string | null }> {
  const rows = await selectOps(db, userId, page);
  const items = rows.slice(0, page.limit).map((row) => {
    const {
      generationKind: _k,
      generationStatus: _gs,
      generationErrorCode: _ge,
      generationCount: _gc,
      pricePerImage: _p,
      priceTotal: _t,
      hadExpiringCharge: _e,
      sumErrorRefunds: _sr,
      minErrorRefund: _mr,
      failedResultsCount: _fr,
      ...op
    } = row;
    if (op.kind === "refund" && op.reason) {
      return { ...op, reason: op.reason === ACTUAL_COST_REFUND ? ACTUAL_COST_TITLE : refundNote(row) };
    }
    if (op.kind === "charge" && op.reason === null) {
      const note = chargeExpiredNote(row);
      if (note) return { ...op, reason: note };
    }
    return op;
  });
  return { items, nextCursor: rows.length > page.limit ? items.at(-1)!.id : null };
}

export function describeOperation(row: Pick<HistoryRow, "kind" | "generationKind" | "reason" | "creditLotId">): { title: string; note: string | null } {
  switch (row.kind) {
    case "charge": return { title: row.generationKind === "video" ? "Генерация видео" : "Генерация картинки", note: null };
    case "refund": return row.reason === ACTUAL_COST_REFUND ? { title: ACTUAL_COST_TITLE, note: null } : { title: "Возврат за неудачную генерацию", note: row.reason };
    case "expire": return { title: "Сгорели кредиты со сроком", note: null };
    case "debit": return { title: "Списание администратором", note: row.reason || null };
    case "grant": return {
      title: "Начисление от студии",
      note: [row.reason, row.creditLotId ? "Кредиты со сроком" : null].filter(Boolean).join(" · ") || null,
    };
  }
}

export async function listOwnHistory(db: Db, userId: string, page: { cursor?: string; limit: number }): Promise<CreditHistoryPageDto> {
  const rows = await selectOps(db, userId, page);
  const items = rows.slice(0, page.limit).map((row) => {
    const { title, note } = describeOperation(row);
    return {
      id: row.id, title,
      note: row.kind === "refund" ? refundNote(row) : row.kind === "charge" ? chargeExpiredNote(row) : note,
      amount: row.amount, createdAt: row.createdAt.toISOString(),
    };
  });
  return { items, nextCursor: rows.length > page.limit ? items.at(-1)!.id : null };
}
