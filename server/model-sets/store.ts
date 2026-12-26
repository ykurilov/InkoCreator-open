// «Мои модели»: пользовательские наборы, стартовый набор и новинки админа.
import { and, eq, getTableColumns, isNotNull, sql, type SQL } from "drizzle-orm";
import type { AdminModelsDto, AdminModelsKind } from "@shared/api/model-sets";
import { MODELS, publicCatalog } from "@shared/catalog";
import {
  applyOp, byFrequency, filterKnown, mergeNovelties, MODEL_KINDS, noveltyUntil, seedSet, USAGE_WINDOW,
  type ModelKind, type ModelSet, type ModelSetOp, type ModelSetsDto, type ModelUsage, type OrderMode,
} from "@shared/model-sets";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import { withTransaction, type Db, type Tx } from "../db/client.ts";
import { catalogModelMarks, userModelSets } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { providerCatalog } from "../generation/provider-catalog.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { loadServiceSettings } from "../service-settings/index.ts";

const KNOWN: Record<ModelKind, string[]> = {
  image: MODELS.map((m) => m.id),
  video: videoCatalog.map((m) => m.id),
};

export const isModelKind = (value: string): value is ModelKind => (MODEL_KINDS as readonly string[]).includes(value);
const requireKnown = (kind: ModelKind, ids: readonly string[]) => {
  if (ids.some((id) => !KNOWN[kind].includes(id))) throw invalid([{ path: "modelId", message: "Такой модели нет" }]);
};

type Marks = (typeof catalogModelMarks.$inferSelect)[];
type Executor = Db | Tx;
type AdminMarks = (Marks[number] & { stamp: string })[];

const toSet = (row: typeof userModelSets.$inferSelect): ModelSet => ({ models: row.models, orderMode: row.orderMode as OrderMode, removed: row.removed });
const loadMarks = (db: Executor): Promise<Marks> => db.select().from(catalogModelMarks);
const loadAdminMarks = (db: Executor): Promise<AdminMarks> =>
  db.select({ ...getTableColumns(catalogModelMarks), stamp: sql<string>`(extract(epoch from ${catalogModelMarks.updatedAt}) * 1000000)::bigint::text` }).from(catalogModelMarks);

async function usageOf(db: Executor, userId: string): Promise<Record<ModelKind, ModelUsage>> {
  const result = await db.execute<{ kind: ModelKind; model_id: string; uses: number }>(sql`
    select k.kind, g.model_id, count(*)::int as uses
    from unnest(array['image', 'video']::generation_kind[]) as k(kind)
    cross join lateral (
      select model_id from generations
      where user_id = ${userId} and kind = k.kind and params->'upscale' is null
      order by id desc limit ${USAGE_WINDOW}
    ) g group by k.kind, g.model_id`);
  const usage: Record<ModelKind, ModelUsage> = { image: {}, video: {} };
  for (const row of result.rows) if (KNOWN[row.kind].includes(row.model_id)) usage[row.kind][row.model_id] = row.uses;
  return usage;
}

const starterOf = (marks: Marks, kind: ModelKind) =>
  marks.filter((m) => m.kind === kind && m.starterPosition !== null && KNOWN[kind].includes(m.modelId))
    .sort((a, b) => a.starterPosition! - b.starterPosition!).map((m) => m.modelId);

const activeNovelties = (marks: Marks, kind: ModelKind, now: Date) =>
  marks.filter((m) => m.kind === kind && m.noveltyAt !== null && KNOWN[kind].includes(m.modelId))
    .map((m) => ({ modelId: m.modelId, until: noveltyUntil(m.noveltyAt!) }))
    .filter((n) => n.until > now)
    .sort((a, b) => b.until.getTime() - a.until.getTime());

async function lockedSet(tx: Tx, deps: Pick<AppDeps, "clock">, userId: string, kind: ModelKind): Promise<ModelSet> {
  const where = and(eq(userModelSets.userId, userId), eq(userModelSets.kind, kind));
  const [row] = await tx.select().from(userModelSets).where(where).for("update");
  if (row) return toSet(row);
  const [usage, marks] = await Promise.all([usageOf(tx, userId), loadMarks(tx)]);
  const novelties = activeNovelties(marks, kind, deps.clock.now()).map((n) => n.modelId);
  await tx.insert(userModelSets).values({ userId, kind, ...seedSet(byFrequency(usage[kind]), starterOf(marks, kind), novelties) }).onConflictDoNothing();
  return toSet((await tx.select().from(userModelSets).where(where).for("update"))[0]!);
}

const saveSet = (tx: Tx, userId: string, kind: ModelKind, set: ModelSet) =>
  tx.update(userModelSets)
    .set({ models: set.models, removed: set.removed, orderMode: set.orderMode, updatedAt: sql`now()` })
    .where(and(eq(userModelSets.userId, userId), eq(userModelSets.kind, kind)));

export async function bootstrapFor(deps: Pick<AppDeps, "db" | "clock">, userId: string): Promise<ModelSetsDto> {
  const now = deps.clock.now();
  const [usage, marks, rows] = await Promise.all([
    usageOf(deps.db, userId), loadMarks(deps.db), deps.db.select().from(userModelSets).where(eq(userModelSets.userId, userId)),
  ]);
  const sets = {} as Record<ModelKind, ModelSet>;
  for (const kind of MODEL_KINDS) {
    const novelties = activeNovelties(marks, kind, now).map((n) => n.modelId);
    const row = rows.find((r) => r.kind === kind), current = row ? toSet(row) : null;
    const settled = current && mergeNovelties(current, novelties) === current;
    sets[kind] = filterKnown(
      settled ? current : await withTransaction(deps.db, async (tx) => {
        const locked = await lockedSet(tx, deps, userId, kind);
        const merged = mergeNovelties(locked, novelties);
        if (merged !== locked) await saveSet(tx, userId, kind, merged);
        return merged;
      }),
      KNOWN[kind],
    );
  }
  return {
    ...sets, usage,
    novelties: MODEL_KINDS.flatMap((kind) => activeNovelties(marks, kind, now).map((n) => ({ kind, modelId: n.modelId, until: n.until.toISOString() }))),
  };
}

export async function applyUserOp(deps: Pick<AppDeps, "db" | "clock">, userId: string, kind: ModelKind, op: ModelSetOp): Promise<ModelSet> {
  if (op.op === "add" || op.op === "remove") requireKnown(kind, [op.modelId]);
  const next = await withTransaction(deps.db, async (tx) => {
    const updated = applyOp(await lockedSet(tx, deps, userId, kind), op);
    await saveSet(tx, userId, kind, updated);
    return updated;
  });
  return filterKnown(next, KNOWN[kind]);
}

const revisionOf = (marks: AdminMarks, kind: ModelKind) => {
  const stamps = marks.filter((m) => m.kind === kind).map((m) => Number(m.stamp));
  return stamps.length ? Math.max(...stamps) : null;
};

const adminKind = (marks: AdminMarks, kind: ModelKind): AdminModelsKind => ({
  starter: starterOf(marks, kind),
  novelties: marks
    .filter((m) => m.kind === kind && m.noveltyAt !== null && KNOWN[kind].includes(m.modelId))
    .sort((a, b) => b.noveltyAt!.getTime() - a.noveltyAt!.getTime())
    .map((m) => ({ modelId: m.modelId, markedAt: m.noveltyAt!.toISOString(), until: noveltyUntil(m.noveltyAt!).toISOString() })),
  revision: revisionOf(marks, kind),
});

export async function adminState(deps: Pick<AppDeps, "db">): Promise<AdminModelsDto> {
  const [marks, settings] = await Promise.all([loadAdminMarks(deps.db), loadServiceSettings(deps.db)]);
  const raw = providerCatalog({ elevenlabs: { prices: settings.elevenlabsPrices } });
  return {
    image: adminKind(marks, "image"),
    video: adminKind(marks, "video"),
    catalog: {
      ...publicCatalog(1, raw),
      video: { priceVersion: videoPriceVersion(1, raw.video), models: raw.video },
    },
  };
}

async function beginMarksWrite(tx: Tx, kind: ModelKind, revision: number | null | undefined): Promise<SQL> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`starter-set:${kind}`}, 0))`);
  if (revision !== undefined && revisionOf(await loadAdminMarks(tx), kind) !== revision) {
    throw new HttpError(409, "conflict", "Отметки уже изменились — например, в другой вкладке. Экран обновлён, проверьте и сохраните снова");
  }
  const result = await tx.execute<{ at: string }>(sql`
    select greatest(clock_timestamp(), (select max(updated_at) + interval '1 microsecond' from catalog_model_marks where kind = ${kind}))::text as at`);
  return sql`${result.rows[0]!.at}::timestamptz`;
}

export async function setStarter(deps: Pick<AppDeps, "db">, adminId: string, kind: ModelKind, models: string[], revision?: number | null): Promise<AdminModelsKind> {
  requireKnown(kind, models);
  return withTransaction(deps.db, async (tx) => {
    const at = await beginMarksWrite(tx, kind, revision);
    await tx.update(catalogModelMarks).set({ starterPosition: null, updatedBy: adminId, updatedAt: at })
      .where(and(eq(catalogModelMarks.kind, kind), isNotNull(catalogModelMarks.starterPosition)));
    for (const [position, modelId] of [...new Set(models)].entries()) {
      await tx.insert(catalogModelMarks).values({ kind, modelId, starterPosition: position, updatedBy: adminId, updatedAt: at })
        .onConflictDoUpdate({ target: [catalogModelMarks.kind, catalogModelMarks.modelId], set: { starterPosition: position, updatedBy: adminId, updatedAt: at } });
    }
    return adminKind(await loadAdminMarks(tx), kind);
  });
}

export async function setNovelty(
  deps: Pick<AppDeps, "db" | "clock">, adminId: string, kind: ModelKind, modelId: string, on: boolean, revision?: number | null,
): Promise<AdminModelsKind> {
  requireKnown(kind, [modelId]);
  const noveltyAt = on ? deps.clock.now() : null;
  return withTransaction(deps.db, async (tx) => {
    const at = await beginMarksWrite(tx, kind, revision);
    await tx.insert(catalogModelMarks).values({ kind, modelId, noveltyAt, updatedBy: adminId, updatedAt: at })
      .onConflictDoUpdate({
        target: [catalogModelMarks.kind, catalogModelMarks.modelId],
        set: { noveltyAt: on ? sql`coalesce(${catalogModelMarks.noveltyAt}, ${noveltyAt!.toISOString()}::timestamptz)` : null, updatedBy: adminId, updatedAt: at },
      });
    return adminKind(await loadAdminMarks(tx), kind);
  });
}
