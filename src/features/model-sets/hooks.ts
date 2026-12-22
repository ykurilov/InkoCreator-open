import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useToast } from "@ykurilov/ds-react";
import { pinOrderOp, type ModelKind, type ModelSet, type ModelSetOp, type ModelSetsDto, type OrderMode } from "@shared/model-sets";
import { api } from "@/lib/api";
import { fetchBootstrap } from "@/lib/bootstrap";
import { createModelSetSaves, modelSetsKey } from "./saves";

const EMPTY_SET: ModelSet = { models: [], orderMode: "usage", removed: [] };
const sendOp = (kind: ModelKind, op: ModelSetOp) =>
  api<ModelSet>(`/api/model-sets/${kind}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(op) });
const savesByClient = new WeakMap<QueryClient, ReturnType<typeof createModelSetSaves>>();

export const useModelSets = (): ModelSetsDto | undefined =>
  useQuery({ queryKey: modelSetsKey, queryFn: async () => (await fetchBootstrap()).modelSets, staleTime: Infinity }).data;

export const setOf = (dto: ModelSetsDto | undefined, kind: ModelKind): ModelSet => dto?.[kind] ?? EMPTY_SET;

export const activeNoveltyIds = (dto: ModelSetsDto | undefined, kind: ModelKind, now = Date.now()): string[] =>
  (dto?.novelties ?? []).filter((n) => n.kind === kind && Date.parse(n.until) > now).map((n) => n.modelId);

export function useModelSetActions(kind: ModelKind) {
  const client = useQueryClient();
  const toast = useToast();
  let saves = savesByClient.get(client);
  if (!saves) savesByClient.set(client, (saves = createModelSetSaves(client, sendOp)));
  const apply = (op: ModelSetOp) => void saves.apply(kind, op, () => toast.show({ message: "Не удалось сохранить. Попробуйте ещё раз" }));
  return {
    add: (modelId: string) => apply({ op: "add", modelId }),
    remove: (modelId: string): (() => void) => {
      const before = setOf(client.getQueryData<ModelSetsDto>(modelSetsKey), kind);
      apply({ op: "remove", modelId });
      return () => {
        apply({ op: "add", modelId });
        if (before.orderMode === "manual") apply({ op: "order", models: before.models });
      };
    },
    reorder: (models: string[]) => apply({ op: "order", models }),
    setMode: (mode: OrderMode) => {
      const dto = client.getQueryData<ModelSetsDto>(modelSetsKey);
      apply(mode === "manual" ? pinOrderOp(setOf(dto, kind), dto?.usage[kind] ?? {}, activeNoveltyIds(dto, kind)) : { op: "mode", mode });
    },
  };
}
