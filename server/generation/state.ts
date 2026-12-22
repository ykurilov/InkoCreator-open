import type { GenerationStatus } from "@shared/api/generations";

export type { GenerationStatus };
export type FinalStatus = "completed" | "partial" | "failed";

const TRANSITIONS: Record<GenerationStatus, readonly GenerationStatus[]> = {
  queued: ["submitting", "failed"],
  submitting: ["running", "failed", "queued"],
  running: ["completed", "partial", "failed", "queued"],
  completed: [],
  partial: [],
  failed: [],
};

export const ACTIVE_STATUSES = ["queued", "submitting", "running"] as const satisfies GenerationStatus[];
export const isFinal = (s: GenerationStatus): s is FinalStatus => s === "completed" || s === "partial" || s === "failed";
export const canTransition = (from: GenerationStatus, to: GenerationStatus): boolean => TRANSITIONS[from].includes(to);
export const finalStatus = (readyCount: number, count: number): FinalStatus => (readyCount >= count ? "completed" : readyCount > 0 ? "partial" : "failed");
export const canArriveLate = (result: { status: string; failureCode: string | null; deletedAt?: Date | null }, lateWatchUntil: Date | null, now: Date): boolean =>
  result.status === "failed" && result.failureCode === "timeout" && !result.deletedAt && lateWatchUntil !== null && lateWatchUntil > now;
export const statusOfVariants = (variants: { status: string }[]): FinalStatus | null =>
  variants.some((v) => v.status === "pending") ? null : finalStatus(variants.filter((v) => v.status === "ready").length, variants.length);
