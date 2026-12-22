// Личный набор моделей «Мои модели»: чистые правила для сервера и экрана.

export type ModelKind = "image" | "video";
export const MODEL_KINDS: readonly ModelKind[] = ["image", "video"];
export type OrderMode = "usage" | "manual";
export type ModelSet = { models: string[]; orderMode: OrderMode; removed: string[] };
export type ModelUsage = Record<string, number>;
export type Novelty = { kind: ModelKind; modelId: string; until: string };
export type ModelSetsDto = { image: ModelSet; video: ModelSet; usage: Record<ModelKind, ModelUsage>; novelties: Novelty[] };

export type ModelSetOp =
  | { op: "add"; modelId: string }
  | { op: "remove"; modelId: string }
  | { op: "order"; models: string[] }
  | { op: "mode"; mode: OrderMode };

export const NOVELTY_DAYS = 14;
export const USAGE_WINDOW = 100;
export const noveltyUntil = (markedAt: Date): Date => new Date(markedAt.getTime() + NOVELTY_DAYS * 24 * 3_600_000);

const unique = (ids: readonly string[]) => [...new Set(ids)];

export function applyOp(set: ModelSet, op: ModelSetOp): ModelSet {
  switch (op.op) {
    case "add":
      return { ...set, models: set.models.includes(op.modelId) ? set.models : [...set.models, op.modelId], removed: set.removed.filter((id) => id !== op.modelId) };
    case "remove":
      return { ...set, models: set.models.filter((id) => id !== op.modelId), removed: set.removed.includes(op.modelId) ? set.removed : [...set.removed, op.modelId] };
    case "order": {
      const placed = unique(op.models).filter((id) => set.models.includes(id));
      return { ...set, orderMode: "manual", models: [...placed, ...set.models.filter((id) => !placed.includes(id))] };
    }
    case "mode":
      return { ...set, orderMode: op.mode };
  }
}

export function orderMine(set: ModelSet, usage: ModelUsage, activeNovelties: readonly string[]): string[] {
  const fresh = set.models.filter((id) => activeNovelties.includes(id));
  const rest = set.models.filter((id) => !activeNovelties.includes(id));
  if (set.orderMode === "usage") rest.sort((a, b) => (usage[b] ?? 0) - (usage[a] ?? 0));
  return [...fresh, ...rest];
}

export const pinOrderOp = (set: ModelSet, usage: ModelUsage, activeNovelties: readonly string[]): ModelSetOp =>
  ({ op: "order", models: orderMine(set, usage, activeNovelties) });

export const seedSet = (usedByFrequency: readonly string[], starter: readonly string[], novelties: readonly string[]): ModelSet =>
  ({ models: unique([...novelties, ...usedByFrequency, ...starter]), orderMode: "usage", removed: [] });

export function mergeNovelties(set: ModelSet, novelties: readonly string[]): ModelSet {
  const missing = unique(novelties).filter((id) => !set.models.includes(id) && !set.removed.includes(id));
  return missing.length === 0 ? set : { ...set, models: [...missing, ...set.models] };
}

export const filterKnown = (set: ModelSet, known: readonly string[]): ModelSet =>
  ({ ...set, models: set.models.filter((id) => known.includes(id)), removed: set.removed.filter((id) => known.includes(id)) });

export const byFrequency = (usage: ModelUsage): string[] =>
  Object.entries(usage).sort((a, b) => b[1] - a[1]).map(([id]) => id);
