import { useCallback } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useToast } from "@ykurilov/ds-react";
import type { DeleteResultResponse, FeedItem } from "@shared/api/feed";
import { api, ApiRequestError } from "@/lib/api";
import { feedKeys, removeResult, returnResult } from "./cache";

const UNDO_MS = 10_000;
const isGone = (id: string) => api<FeedItem>(`/api/results/${id}`).then(() => false, (e: unknown) => e instanceof ApiRequestError && e.status === 404);
const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

export async function deleteResult(client: QueryClient, item: FeedItem): Promise<"deleted" | "already_gone"> {
  const interrupted = client.getQueryCache().findAll({ queryKey: feedKeys.root, fetchStatus: "fetching" }).map((query) => query.queryKey);
  await client.cancelQueries({ queryKey: feedKeys.root });
  removeResult(client, item.id);
  try {
    await api<DeleteResultResponse>(`/api/results/${item.id}`, { method: "DELETE" });
    void client.invalidateQueries({ queryKey: ["result", item.id] });
    return "deleted";
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return "already_gone";
    if (!(error instanceof ApiRequestError) && (await isGone(item.id))) return "deleted";
    returnResult(client, item);
    throw error;
  } finally {
    for (const queryKey of interrupted) void client.refetchQueries({ queryKey, exact: true });
  }
}

export async function restoreResult(client: QueryClient, id: string): Promise<void> {
  returnResult(client, await api<FeedItem>(`/api/results/${id}/restore`, { method: "POST" }));
}

export function useDeleteResult(): (item: FeedItem) => void {
  const client = useQueryClient();
  const toast = useToast();
  return useCallback(
    (item: FeedItem) => {
      deleteResult(client, item).then(
        (outcome) => {
          if (outcome === "already_gone") return toast.show({ message: "Удалено" });
          toast.show({
            message: "Удалено",
            actionLabel: "Вернуть",
            onAction: () => restoreResult(client, item.id).catch((error: unknown) => toast.show({ message: errorText(error, "Не получилось вернуть") })),
            duration: UNDO_MS,
          });
        },
        (error: unknown) => toast.show({ message: errorText(error, "Не получилось удалить") }),
      );
    },
    [client, toast],
  );
}
