import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { deleteFiles, readFile, saveFile } from "../files/index.ts";
import type { ProviderEvent } from "../providers/types.ts";

export const isMcpSyncTaskId = (taskId: string | null | undefined): taskId is string =>
  typeof taskId === "string" && taskId.startsWith("mcp-sync:");

export function mcpSyncKey(taskId: string): string {
  const safeId = createHash("sha256").update(taskId).digest("hex");
  return `mcp-sync/${safeId}.json`;
}

export async function saveMcpSyncEvent(config: Config, taskId: string, event: ProviderEvent): Promise<void> {
  await saveFile(config, mcpSyncKey(taskId), Buffer.from(JSON.stringify(event), "utf8"), "application/json");
}

export async function readMcpSyncEvent(config: Config, taskId: string): Promise<ProviderEvent | null> {
  const file = await readFile(config, mcpSyncKey(taskId));
  if (!file) return null;
  try {
    const parsed: unknown = JSON.parse(file.data.toString("utf8"));
    return parsed && typeof parsed === "object" && "kind" in parsed && "taskId" in parsed ? (parsed as ProviderEvent) : null;
  } catch {
    return null;
  }
}

export async function deleteMcpSyncEvent(config: Config, taskId: string): Promise<void> {
  await deleteFiles(config, [mcpSyncKey(taskId)]).catch(() => {});
}
