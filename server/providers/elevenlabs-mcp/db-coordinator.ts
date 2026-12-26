import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { mcpPacingSlots } from "../../db/schema.ts";
import { McpGatewayError } from "./mcp-client.ts";
import type { PacingCategory } from "./pacing-queue.ts";

// Межпроцессная координация слота MCP-набора через PostgreSQL (blue/green): захват/освобождение в короткой
// транзакции с pg_advisory_xact_lock без удержания соединения БД на время HTTP-запроса.

const DEFAULT_LEASE_MS = 75_000;
const MIN_WAIT_MS = 25;
const MAX_WAIT_MS = 1_000;
const TOUCH_EVERY_MS = 15_000;

export type McpSlotLease = {
  owns(): Promise<boolean>;
};

export type McpSlotRunOptions<T> = {
  submitGapMs?: number;
  beforeSubmit?: () => Promise<boolean>;
  touch?: () => Promise<void>;
  onCancelled?: () => T;
  wasSkipped?: (result: T) => boolean;
};

export type McpCrossProcessCoordinator = {
  run<T>(category: PacingCategory, work: (lease?: McpSlotLease) => Promise<T>, options?: McpSlotRunOptions<T>): Promise<T>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pgCode = (e: unknown): string | undefined =>
  (e as { code?: string; cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code;

export function createDbMcpCoordinator(params: {
  db: Db;
  keySetId: string;
  leaseMs?: number;
  renewIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): McpCrossProcessCoordinator {
  const { db, keySetId } = params;
  const leaseMs = params.leaseMs ?? DEFAULT_LEASE_MS;
  const renewIntervalMs = params.renewIntervalMs ?? Math.max(1_000, Math.floor(leaseMs / 3));
  const maxWaitMs = params.maxWaitMs ?? MAX_WAIT_MS;
  const sleep = params.sleep ?? defaultSleep;
  const now = params.now ?? Date.now;

  async function tryAcquire(category: PacingCategory) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inko_mcp_slot'), hashtext(${keySetId}))`);
        const [slot] = await tx.select().from(mcpPacingSlots).where(eq(mcpPacingSlots.keySetId, keySetId));
        const cur = now();
        if (slot?.holderId && slot.busyUntil && slot.busyUntil.getTime() > cur) {
          return { acquired: false as const, waitMs: Math.min(maxWaitMs, Math.max(MIN_WAIT_MS, slot.busyUntil.getTime() - cur)) };
        }
        if (category === "submit" && slot?.nextSubmitAt && slot.nextSubmitAt.getTime() > cur) {
          return { acquired: false as const, waitMs: Math.min(maxWaitMs, Math.max(10, slot.nextSubmitAt.getTime() - cur)) };
        }
        const holderId = randomUUID();
        const busyUntil = new Date(cur + leaseMs);
        await tx
          .insert(mcpPacingSlots)
          .values({ keySetId, holderId, busyUntil, nextSubmitAt: slot?.nextSubmitAt ?? null })
          .onConflictDoUpdate({ target: mcpPacingSlots.keySetId, set: { holderId, busyUntil } });
        return { acquired: true as const, holderId };
      });
    } catch (error) {
      if (pgCode(error) === "23503") return { missingKeySet: true as const };
      throw error;
    }
  }

  async function renewLease(holderId: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inko_mcp_slot'), hashtext(${keySetId}))`);
      const cur = now();
      const busyUntil = new Date(cur + leaseMs);
      const [updated] = await tx
        .update(mcpPacingSlots)
        .set({ busyUntil })
        .where(and(eq(mcpPacingSlots.keySetId, keySetId), eq(mcpPacingSlots.holderId, holderId), gt(mcpPacingSlots.busyUntil, new Date(cur))))
        .returning({ holderId: mcpPacingSlots.holderId });
      return updated !== undefined;
    });
  }

  async function release(holderId: string, category: PacingCategory, submitGapMs: number, skipped: boolean) {
    await db
      .transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inko_mcp_slot'), hashtext(${keySetId}))`);
        const nextSubmitAt = category === "submit" && !skipped && submitGapMs > 0 ? new Date(now() + submitGapMs) : undefined;
        await tx
          .update(mcpPacingSlots)
          .set({ holderId: null, busyUntil: null, ...(nextSubmitAt ? { nextSubmitAt } : {}) })
          .where(and(eq(mcpPacingSlots.keySetId, keySetId), eq(mcpPacingSlots.holderId, holderId)));
      })
      .catch(() => {});
  }

  return {
    async run<T>(category: PacingCategory, work: (lease?: McpSlotLease) => Promise<T>, options?: McpSlotRunOptions<T>): Promise<T> {
      if (options?.beforeSubmit && !(await options.beforeSubmit()) && options.onCancelled) return options.onCancelled();
      let holderId: string | null = null;
      let lastTouch = now();
      for (;;) {
        const attempt = await tryAcquire(category);
        if ("missingKeySet" in attempt) {
          throw new McpGatewayError("MCP-набор ключей отсутствует в базе", { kind: "mcp_not_connected", failureCode: "provider_misconfigured", isSetupProblem: true });
        }
        if (attempt.acquired) { holderId = attempt.holderId; break; }
        if ((options?.touch || (options?.beforeSubmit && options?.onCancelled)) && now() - lastTouch >= TOUCH_EVERY_MS) {
          lastTouch = now();
          if (options.beforeSubmit && options.onCancelled && !(await options.beforeSubmit())) {
            return options.onCancelled();
          }
          if (options.touch) await options.touch().catch(() => {});
        }
        await sleep(attempt.waitMs);
      }
      let skipped = true;
      let renewing = false;
      const timer = renewIntervalMs > 0
        ? setInterval(() => {
            if (renewing || !holderId) return;
            renewing = true;
            void renewLease(holderId).catch(() => {}).finally(() => { renewing = false; });
          }, renewIntervalMs)
        : null;
      timer?.unref();
      try {
        if (options?.beforeSubmit && !(await options.beforeSubmit()) && options.onCancelled) {
          skipped = true;
          return options.onCancelled();
        }
        const lease: McpSlotLease = { owns: () => renewLease(holderId!) };
        skipped = false;
        const result = await work(lease);
        skipped = Boolean(options?.wasSkipped?.(result));
        return result;
      } finally {
        if (timer) clearInterval(timer);
        if (holderId) await release(holderId, category, options?.submitGapMs ?? 0, skipped);
      }
    },
  };
}
