import type { QueryClient } from "@tanstack/react-query";
import type { FeedItem } from "@shared/api/feed";
import { promptBar } from "@/features/prompt-bar/store";
import { addResultAsFrame, addResultAsReference } from "@/features/references";
import { generationQueryOptions } from "./queries";
import { repeatRefusal } from "./repeat";
import type { DownloadFormat } from "./download-format";

export { toggleFavorite } from "@/features/feed/toggleFavorite";

export async function repeatGeneration(client: QueryClient, generationId: string): Promise<void> {
  const generation = await client.fetchQuery(generationQueryOptions(generationId));
  const refusal = repeatRefusal(generation);
  if (refusal) throw new Error(refusal);
  promptBar.fillFrom(generation);
}

export async function repeatWork(client: QueryClient, item: FeedItem): Promise<void> {
  if (item.kind !== "image" || !item.upscale) return repeatGeneration(client, item.generationId);
  const source = (await client.fetchQuery(generationQueryOptions(item.generationId))).upscale?.source;
  if (!source) throw new Error("Исходная картинка удалена — повторять нечего");
  return repeatGeneration(client, source.generationId);
}

export const addAsReference = (resultId: string) => addResultAsReference(resultId);
export const continueFromLastFrame = (videoResultId: string) => addResultAsFrame(videoResultId, "first", "video-last-frame");
export const addAsFrame = (imageResultId: string, slot: "first" | "last") => addResultAsFrame(imageResultId, slot, "image");
export const downloadUrl = (resultId: string, format: DownloadFormat = "original") =>
  `/api/results/${resultId}/download${format === "jpeg" ? "?format=jpeg" : ""}`;

export async function copyPrompt(client: QueryClient, generationId: string): Promise<void> {
  const options = generationQueryOptions(generationId);
  const known = client.getQueryData(options.queryKey);
  if (known) return navigator.clipboard.writeText(known.prompt);
  const prompt = client.fetchQuery(options).then((details) => details.prompt);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": prompt.then((text) => new Blob([text], { type: "text/plain" })) })]);
  } catch {
    await navigator.clipboard.writeText(await prompt);
  }
}
