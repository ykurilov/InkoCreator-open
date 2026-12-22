import { useEffect } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ExpiringCreditsDto, WalletDto } from "@shared/api/credits";
import { api } from "./api";
import { fetchBootstrap, queryKeys } from "./bootstrap";

const AFTER_EXPIRY_MS = 3000;
const RETRY_MS = 30_000;
const MAX_WAIT_MS = 2 ** 31 - 1;

export async function refreshWallet(client: QueryClient): Promise<WalletDto> {
  const startedAt = Date.now();
  const fresh = await api<WalletDto>("/api/balance");
  const newer = <T>(key: readonly string[]) => {
    const state = client.getQueryState<T>(key);
    return state && state.data !== undefined && state.dataUpdatedAt >= startedAt ? state.data : undefined;
  };
  const wallet = { balance: newer<number>(queryKeys.balance) ?? fresh.balance, expiring: newer<ExpiringCreditsDto>(queryKeys.expiring) ?? fresh.expiring };
  client.setQueryData(queryKeys.balance, wallet.balance);
  client.setQueryData(queryKeys.expiring, wallet.expiring);
  return wallet;
}

export function useExpiringCreditsQuery() {
  const client = useQueryClient();
  return useQuery({ queryKey: queryKeys.expiring, queryFn: async () => (await refreshWallet(client)).expiring, staleTime: Infinity });
}

export const useExpiringCredits = (): ExpiringCreditsDto | undefined => useExpiringCreditsQuery().data;

export function useSpendable(): number {
  return useQuery({ queryKey: queryKeys.balance, queryFn: async () => (await fetchBootstrap()).balance, staleTime: Infinity }).data ?? 0;
}

export function useRefreshOnCreditsExpiry() {
  const client = useQueryClient();
  const expiresAt = useExpiringCredits()?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const wait = Date.parse(expiresAt) - Date.now() + AFTER_EXPIRY_MS;
    if (wait > MAX_WAIT_MS) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const wallet = await refreshWallet(client).catch(() => null);
      if (stopped || (wallet && wallet.expiring.expiresAt !== expiresAt)) return;
      timer = setTimeout(() => void check(), RETRY_MS);
    };
    timer = setTimeout(() => void check(), Math.max(0, wait));
    return () => { stopped = true; clearTimeout(timer); };
  }, [client, expiresAt]);
}
