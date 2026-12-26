import { z } from "zod";
import type { PublicCatalog } from "../catalog-core.ts";
import type { PublicVideoCatalog } from "../video-types.ts";

// Адреса «Моих моделей».

export const modelKindSchema = z.enum(["image", "video"]);
const modelIdSchema = z.string().min(1).max(100);
/** Каталог вкладки — пара десятков моделей: сотни с запасом хватает. */
const modelListSchema = z.array(modelIdSchema).max(100);

export const modelSetOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), modelId: modelIdSchema }),
  z.object({ op: z.literal("remove"), modelId: modelIdSchema }),
  z.object({ op: z.literal("order"), models: modelListSchema }),
  z.object({ op: z.literal("mode"), mode: z.enum(["usage", "manual"]) }),
]);

/** Версия отметок вкладки, от которой сделана запись; без неё (прежний клиент) запись не сверяется. */
const revisionSchema = z.number().int().nonnegative().nullable().optional();
export const starterBodySchema = z.object({ models: modelListSchema, revision: revisionSchema });
export const noveltyBodySchema = z.object({ modelId: modelIdSchema, on: z.boolean(), revision: revisionSchema });

/** Отметки админа на вкладку: стартовый набор по порядку и новинки (даты — ISO). */
export type AdminModelsKind = {
  starter: string[];
  novelties: { modelId: string; markedAt: string; until: string }[];
  /** Версия отметок вкладки: растёт с каждой записью (микросекунды последней), null — отметок ещё не было. */
  revision: number | null;
};
export type AdminModelsCatalog = PublicCatalog & { video: PublicVideoCatalog };
export type AdminModelsDto = { image: AdminModelsKind; video: AdminModelsKind; catalog?: AdminModelsCatalog };
