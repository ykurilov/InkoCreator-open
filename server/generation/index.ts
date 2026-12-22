import type { Notifier } from "../db/notify.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { announceWork, createGenerationJobs, type GenerationJobs } from "./jobs.ts";
import { generationRoutes } from "./routes.ts";

export { acceptProviderEvents, failGeneration } from "./accept.ts";
export { announceWork, createGenerationJobs, type GenerationJobs, type JobTimers } from "./jobs.ts";
export { ActiveLimitError, activeWorksCount, assertRoomForWorks, lockActiveWorks } from "./active-limit.ts";
export { launchEdit } from "./brush-edit.ts";
export { launchGeneration, prepareLaunch, repeatedLaunch, type LaunchOutcome, type LaunchPlan } from "./launch.ts";
export { canArriveLate } from "./state.ts";

let active: GenerationJobs | null = null;
let signals: Notifier | undefined;

export function start(deps: AppDeps, copies?: Notifier): void {
  signals = copies;
  const pollMs = deps.config.fakeProvider?.pollMs;
  const pollTiming = pollMs ? { firstMs: pollMs, stepMs: 0, maxMs: pollMs, videoFastMs: pollMs } : undefined;
  active = createGenerationJobs({ ...deps, signals, pollTiming });
  void active.start();
}

export async function stop(): Promise<void> {
  const stopping = active;
  active = null;
  await stopping?.stop();
}

export function wake(): void {
  active?.wake();
  announceWork(signals);
}

export function kick(): void {
  wake();
}

export const routes: ModuleRoutes = generationRoutes(kick);
