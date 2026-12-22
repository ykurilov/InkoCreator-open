import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { connectEvents } from "@/lib/events";
import { useRefreshOnCreditsExpiry } from "@/lib/wallet";

/** Живые события для всего приложения: результаты, баланс, статусы генераций. Только после входа. */
export function LiveEvents() {
  const client = useQueryClient();
  useEffect(() => connectEvents(client), [client]);
  useRefreshOnCreditsExpiry();
  return null;
}
