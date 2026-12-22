import type { QueryClient } from "@tanstack/react-query";
import { applyOp, type ModelKind, type ModelSet, type ModelSetOp, type ModelSetsDto } from "@shared/model-sets";
import { ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/bootstrap";

export const modelSetsKey = queryKeys.modelSets;
export type SendModelSetOp = (kind: ModelKind, op: ModelSetOp) => Promise<ModelSet>;

type KindQueue = { confirmed: ModelSet | null; pending: ModelSetOp[]; chain: Promise<void> };

export function createModelSetSaves(client: QueryClient, send: SendModelSetOp, { retryDelayMs = 1000 }: { retryDelayMs?: number } = {}) {
  const queues: Record<ModelKind, KindQueue> = {
    image: { confirmed: null, pending: [], chain: Promise.resolve() },
    video: { confirmed: null, pending: [], chain: Promise.resolve() },
  };

  const show = (kind: ModelKind) => {
    const queue = queues[kind];
    if (!queue.confirmed) return;
    const shown = queue.pending.reduce(applyOp, queue.confirmed);
    client.setQueryData<ModelSetsDto>(modelSetsKey, (current) => (current ? { ...current, [kind]: shown } : current));
  };

  const sendWithRetry = async (kind: ModelKind, op: ModelSetOp): Promise<ModelSet> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send(kind, op);
      } catch (error) {
        if (attempt >= 1 || (error instanceof ApiRequestError && error.status < 500)) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  };

  return {
    apply(kind: ModelKind, op: ModelSetOp, onFail: () => void): Promise<void> {
      const queue = queues[kind];
      const current = client.getQueryData<ModelSetsDto>(modelSetsKey);
      if (!current) return Promise.resolve();
      if (queue.pending.length === 0) queue.confirmed = current[kind];
      queue.pending.push(op);
      show(kind);
      return (queue.chain = queue.chain.then(async () => {
        try { queue.confirmed = await sendWithRetry(kind, op); }
        catch { onFail(); }
        queue.pending.splice(queue.pending.indexOf(op), 1);
        show(kind);
      }));
    },
  };
}

export function bumpUsage(client: QueryClient, kind: ModelKind, modelId: string) {
  client.setQueryData<ModelSetsDto>(modelSetsKey, (current) =>
    current ? { ...current, usage: { ...current.usage, [kind]: { ...current.usage[kind], [modelId]: (current.usage[kind][modelId] ?? 0) + 1 } } } : current,
  );
}
