// Проверка, сделана ли работа в студии (по цепочке источников).
import { eq } from "drizzle-orm";
import { CHARACTER_SHEET_MODEL_ID } from "@shared/api/character-sheets";
import { isImageEdit } from "@shared/api/edit-kinds";
import type { Db, Tx } from "../db/client.ts";
import { generationReferences, generations, references, results } from "../db/schema.ts";

const MAX_DEPTH = 32;
const LEGACY_UPSCALER_IDS = new Set(["topaz-wonder-4", "bria-upscale", "nano-banana-3-upscale", "clarity-upscale"]);
const keepsSourcePicture = (modelId: string, params: unknown) =>
  isImageEdit({ modelId }) ||
  modelId === CHARACTER_SHEET_MODEL_ID ||
  LEGACY_UPSCALER_IDS.has(modelId) ||
  Boolean(params && typeof params === "object" && "upscale" in params && (params as { upscale?: unknown }).upscale != null);

async function linkedSourcesOf(db: Db | Tx, generationId: string): Promise<string[] | null> {
  const linked = await db
    .select({ source: references.source, resultId: references.resultId })
    .from(generationReferences)
    .innerJoin(references, eq(references.id, generationReferences.referenceId))
    .where(eq(generationReferences.generationId, generationId));
  const sources: string[] = [];
  for (const ref of linked) {
    if (ref.source === "upload" || !ref.resultId) return null;
    sources.push(ref.resultId);
  }
  return sources;
}

type OriginCheck = { ok: boolean; hitLimit: boolean };

async function checkMadeInStudio(
  db: Db | Tx,
  resultId: string,
  depth: number,
  memo: Map<string, boolean | "visiting">,
): Promise<OriginCheck> {
  if (depth > MAX_DEPTH) return { ok: false, hitLimit: true };
  const cached = memo.get(resultId);
  if (cached === true) return { ok: true, hitLimit: false };
  if (cached === false) return { ok: false, hitLimit: false };
  if (cached === "visiting") return { ok: false, hitLimit: true };

  memo.set(resultId, "visiting");
  const [row] = await db
    .select({
      generationId: generations.id,
      modelId: generations.modelId,
      sourceResultId: generations.sourceResultId,
      params: generations.params,
    })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(eq(results.id, resultId));
  if (!row) { memo.set(resultId, false); return { ok: false, hitLimit: false }; }
  if (!keepsSourcePicture(row.modelId, row.params)) { memo.set(resultId, true); return { ok: true, hitLimit: false }; }

  const studioOrigin = (row.params as Record<string, unknown> | null)?.studioOrigin === true;
  if (studioOrigin) { memo.set(resultId, true); return { ok: true, hitLimit: false }; }

  const linked = await linkedSourcesOf(db, row.generationId);
  if (linked === null) { memo.set(resultId, false); return { ok: false, hitLimit: false }; }

  const sources = row.sourceResultId ? [row.sourceResultId, ...linked] : linked;
  if (sources.length === 0) {
    memo.set(resultId, false);
    return { ok: false, hitLimit: false };
  }

  for (const source of sources) {
    const sub = await checkMadeInStudio(db, source, depth + 1, memo);
    if (!sub.ok) {
      if (sub.hitLimit) {
        // Не кэшируем false при отсечке по глубине/циклу, чтобы не отравить memo для более коротких путей.
        memo.delete(resultId);
        return { ok: false, hitLimit: true };
      }
      memo.set(resultId, false);
      return { ok: false, hitLimit: false };
    }
  }
  memo.set(resultId, true);
  return { ok: true, hitLimit: false };
}

export async function madeInStudio(db: Db | Tx, resultId: string, depth = 0, memo = new Map<string, boolean | "visiting">()): Promise<boolean> {
  return (await checkMadeInStudio(db, resultId, depth, memo)).ok;
}
