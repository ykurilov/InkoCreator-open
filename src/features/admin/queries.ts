import { useQuery } from "@tanstack/react-query";
import { adminKeys, getUser, loadKeySets } from "./admin-api";

// Данные, которые нужны сразу нескольким экранам админки: наборы ключей.

export const useKeySetsResponse = () => useQuery({ queryKey: adminKeys.keySets, queryFn: loadKeySets });
export const useKeySets = () => useQuery({ queryKey: adminKeys.keySets, queryFn: loadKeySets, select: (data) => data.keySets });
export const useAdminUser = (id: string | undefined) =>
  useQuery({ queryKey: adminKeys.user(id ?? ""), queryFn: () => getUser(id!), enabled: Boolean(id) });
