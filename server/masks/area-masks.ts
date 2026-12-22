// Выделения нейросетью: одна маска на человека, картинку (sha256) и область (локальное «Небо» ONNX).
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { ImageMask, MaskArea } from "@shared/api/image-masks";
import type { AreaMaskImage } from "@shared/photo-edit/pixels";
import { newId } from "../db/ids.ts";
import { imageMasks } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logWarning } from "../error-log/index.ts";
import { fileKey, readFile, saveFile, studioFileUrl } from "../files/index.ts";
import { createLimiter } from "../files/limiter.ts";
import { dropUnreferencedFiles, settleFreshWrites } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { rateLimiterOf, type RateLimit } from "../http/rate-limit.ts";
import { loadEditSource, type EditSource } from "../image-edit/index.ts";
import { maskShare } from "./refine.ts";
import { skyLayoutIsPlausible } from "./sky-layout.ts";
import { maskGuideOf, segmentSkyOnGuide, SKY_MODEL_NAME, type SkyOptions } from "./sky.ts";

const EMPTY_SHARE: Record<MaskArea, number> = { sky: 0.01 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const skySlot = createLimiter(2);
export const SKY_MASK_LIMITS = {
  perMinute: { limit: 20, windowMs: 60_000 },
  perHour: { limit: 120, windowMs: 60 * 60_000 },
} satisfies Record<string, RateLimit>;

export type AreaMaskOutcome =
  | { status: "ok"; mask: ImageMask }
  | { status: "error"; code: "not_found" | "not_image" | "mask_failed"; message: string }
  | { status: "error"; code: "rate_limited"; message: string; retryAfterSeconds: number };

type Row = typeof imageMasks.$inferSelect;
type Computed = { mask: AreaMaskImage; model: string };
type Guide = Awaited<ReturnType<typeof maskGuideOf>>;
type MaskValues = Awaited<ReturnType<typeof storedValues>>;

const FAILED: AreaMaskOutcome = { status: "error", code: "mask_failed", message: "Не получилось выделить, попробуйте позже" };
const isDone = (row: Row) => row.status === "ready" || row.status === "empty";
const okMask = (row: Row): AreaMaskOutcome => ({
  status: "ok",
  mask: {
    id: row.id,
    area: row.area as MaskArea,
    status: row.status as ImageMask["status"],
    share: row.share,
    url: row.status === "ready" && row.fileKey ? studioFileUrl(row.fileKey) : null,
    width: row.width,
    height: row.height,
  },
});

async function storedMask(deps: AppDeps, userId: string, sourceKey: string, area: MaskArea) {
  const [row] = await deps.db
    .select()
    .from(imageMasks)
    .where(and(eq(imageMasks.userId, userId), eq(imageMasks.sourceKey, sourceKey), eq(imageMasks.area, area)));
  return row ?? null;
}

async function finishedMask(deps: AppDeps, userId: string, sourceKey: string, area: MaskArea): Promise<AreaMaskOutcome> {
  const winner = await storedMask(deps, userId, sourceKey, area);
  return winner && isDone(winner) ? okMask(winner) : FAILED;
}

async function computeSky(guide: Guide, sky: SkyOptions): Promise<Computed> {
  const mask = await skySlot(() => segmentSkyOnGuide(guide, sky));
  return { mask: skyLayoutIsPlausible(mask) ? mask : { ...mask, data: new Uint8Array(mask.data.length) }, model: SKY_MODEL_NAME };
}

function strongShare(mask: AreaMaskImage) {
  let strong = 0;
  for (let i = 0; i < mask.data.length; i += 1) if (mask.data[i]! >= 128) strong += 1;
  return strong / Math.max(1, mask.data.length);
}

const inFlight = new Map<string, Promise<AreaMaskOutcome>>();

export async function areaMaskFor(deps: AppDeps, userId: string, source: EditSource, area: MaskArea, sky: SkyOptions = {}): Promise<AreaMaskOutcome> {
  const loaded = await loadEditSource(deps, userId, source);
  if ("status" in loaded) return loaded;
  const sourceKey = `sha256:${createHash("sha256").update(loaded.data).digest("hex")}`;
  const stored = await storedMask(deps, userId, sourceKey, area);
  if (stored && isDone(stored)) return okMask(stored);
  const key = `${userId}|${sourceKey}|${area}`;
  let running = inFlight.get(key);
  if (!running) {
    running = maskOf(deps, userId, loaded.data, sourceKey, area, sky).finally(() => inFlight.delete(key));
    inFlight.set(key, running);
  }
  return running;
}

const dropMaskFile = (deps: AppDeps, key: string | null) =>
  dropUnreferencedFiles(
    deps.config,
    [key],
    async () => (await deps.db.select({ id: imageMasks.id }).from(imageMasks).where(eq(imageMasks.fileKey, key!))).length > 0,
    "masks",
  );

async function storedValues(deps: AppDeps, userId: string, area: MaskArea, computed: Computed) {
  const { mask } = computed;
  const empty = strongShare(mask) < EMPTY_SHARE[area];
  const fileKeyOfMask = empty ? null : fileKey(userId, "mask", newId(), "png");
  if (fileKeyOfMask) {
    const png = await sharp(Buffer.from(mask.data.buffer, mask.data.byteOffset, mask.data.length), { raw: { width: mask.width, height: mask.height, channels: 1 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    await settleFreshWrites(deps.config, [fileKeyOfMask], [saveFile(deps.config, fileKeyOfMask, png, "image/png")], "masks", referencedIn(deps.db));
  }
  return {
    model: computed.model,
    status: empty ? "empty" : "ready",
    fileKey: fileKeyOfMask,
    width: empty ? 0 : mask.width,
    height: empty ? 0 : mask.height,
    share: empty ? 0 : Math.round(maskShare(mask) * 1000) / 1000,
  };
}

async function maskOf(
  deps: AppDeps,
  userId: string,
  data: Buffer,
  sourceKey: string,
  area: MaskArea,
  sky: SkyOptions,
): Promise<AreaMaskOutcome> {
  const stored = await storedMask(deps, userId, sourceKey, area);
  if (stored && isDone(stored)) return okMask(stored);
  let guide: Guide;
  try {
    guide = await maskGuideOf(data);
  } catch {
    return { status: "error", code: "not_image", message: "Эту картинку нельзя выделить" };
  }
  for (const [window, rule] of Object.entries(SKY_MASK_LIMITS)) {
    const decision = rateLimiterOf(deps).take(`sky-mask:${window}:${userId}`, rule);
    if (!decision.ok) return { status: "error", code: "rate_limited", message: "Слишком часто. Повторите чуть позже", retryAfterSeconds: decision.retryAfterSeconds };
  }
  let computed: Computed;
  try {
    computed = await computeSky(guide, sky);
  } catch (error) {
    logWarning("masks.failed", error, { module: "masks", details: { area } });
    return FAILED;
  }
  let values: MaskValues;
  try {
    values = await storedValues(deps, userId, area, computed);
  } catch (error) {
    logWarning("masks.failed", error, { module: "masks", details: { area, stage: "save" } });
    return FAILED;
  }
  try {
    const [row] = await deps.db
      .insert(imageMasks)
      .values({ id: newId(), userId, sourceKey, area, ...values, createdAt: deps.clock.now() })
      .onConflictDoNothing()
      .returning();
    if (row) return okMask(row);
  } catch (error) {
    logWarning("masks.failed", error, { module: "masks", details: { area, stage: "write" } });
  }
  await dropMaskFile(deps, values.fileKey);
  return finishedMask(deps, userId, sourceKey, area).catch(() => FAILED);
}

export async function readAreaMask(deps: AppDeps, userId: string, maskId: string): Promise<AreaMaskImage | null> {
  if (!UUID.test(maskId)) return null;
  const [row] = await deps.db
    .select({ fileKey: imageMasks.fileKey, status: imageMasks.status })
    .from(imageMasks)
    .where(and(eq(imageMasks.id, maskId), eq(imageMasks.userId, userId)));
  if (!row || row.status !== "ready" || !row.fileKey) return null;
  const file = await readFile(deps.config, row.fileKey);
  if (!file) return null;
  const { data, info } = await sharp(file.data).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}
