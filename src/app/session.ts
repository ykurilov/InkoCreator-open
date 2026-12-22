import { useQuery } from "@tanstack/react-query";
import type { SessionUser } from "@shared/api/common";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";

/** Пользователь студии. Внутри AuthGate он всегда есть: его кладёт стартовый ответ. */
export function useSessionUser(): SessionUser {
  const { data } = useQuery({
    queryKey: queryKeys.user,
    queryFn: async () => (await fetchBootstrap()).user,
    staleTime: Infinity,
  });
  if (!data) throw new Error("useSessionUser вне AuthGate");
  return data;
}
