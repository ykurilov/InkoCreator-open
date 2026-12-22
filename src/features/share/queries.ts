import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ShareStatus } from "@shared/api/shares";
import { api } from "@/lib/api";

export const shareKeys = { status: (resultId: string) => ["share-status", resultId] as const };
const statusPath = (resultId: string) => `/api/results/${resultId}/share`;

export const useShareStatus = (resultId: string, enabled: boolean) =>
  useQuery({ queryKey: shareKeys.status(resultId), queryFn: () => api<ShareStatus>(statusPath(resultId)), enabled, staleTime: 60_000 });

export function usePublish(resultId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<ShareStatus>(statusPath(resultId), { method: "POST" }),
    onSuccess: (status) => client.setQueryData(shareKeys.status(resultId), status),
  });
}

export function useUnpublish(resultId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<null>(statusPath(resultId), { method: "DELETE" }),
    onSuccess: () => client.setQueryData<ShareStatus>(shareKeys.status(resultId), (s) => (s ? { ...s, url: null } : s)),
  });
}
