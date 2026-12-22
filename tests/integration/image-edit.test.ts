import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generationReferences, generations, results, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { readFile, saveResultImage } from "@server/files/index";
import { editSavesSettled } from "@server/image-edit/index";
import { CROP_MODEL_ID } from "@shared/api/crop";
import { COLOR_MODEL_ID, imageEditResponseSchema, PROCESS_LABEL } from "@shared/api/image-edit";
import { generationDetailsSchema } from "@shared/api/generations";
import { referenceSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// «Редактор» (specs/017-image-color): POST /api/image-edits (кадр и/или цвет) и инструмент агента adjust_image_color.
// Правка — новая работа в ленте без модели и цены, оригинал не трогается, чужое не правится.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");
/** Фото с синим налётом: «Авто» должно сделать его теплее. */
const bluish = () => sharp(ASTRONAUT).resize(640, 480, { fit: "fill" }).tint({ r: 120, g: 150, b: 255 }).png().toBuffer();

async function work(userId: string, data: Buffer, patch: Partial<typeof results.$inferInsert> = {}) {
  const resultId = newId();
  const generationId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data });
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: "астронавт",
    modelId: "gpt-image-2.5-flare",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now, ...patch });
  return { id: resultId, ...saved };
}

async function upload(session: Session, data: Buffer) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(data)], "photo.png", { type: "image/png" }));
  const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  expect([200, 201]).toContain(response.status);
  return referenceSchema.parse(await response.json()).id;
}

const post = (session: Session, body: unknown) => app.request("/api/image-edits", jsonRequest(session.headers, body));
const edit = (sourceResultId: string, change: object, clientId: string = crypto.randomUUID()) => ({ clientId, sourceResultId, ...change });


afterEach(() => editSavesSettled());
const generationOf = async (resultId: string) => {
  // Файл правки считается в фоне после ответа: дождаться.
  await editSavesSettled();
  const [row] = await testDb.current.db
    .select({ generation: generations, result: results })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(eq(results.id, resultId));
  return row!;
};

const meanOf = async (file: Buffer) => {
  const { channels } = await sharp(file).removeAlpha().stats();
  return { r: channels[0]!.mean, g: channels[1]!.mean, b: channels[2]!.mean };
};

describe("«Редактор»: POST /api/image-edits", () => {
  it("цвет своей работы → новая работа того же размера, бесплатно, живым событием; оригинал цел", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await work(me.user.id, await sharp(ASTRONAUT).png().toBuffer());
    const events: AppEvent[] = [];
    const stop = deps.bus.subscribe(me.user.id, (event) => events.push(event));
    const response = await post(me, edit(source.id, { color: { temperature: -60, saturation: 0 } }));
    stop();
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ kind: "image", status: "pending", width: 512, height: 512, modelId: COLOR_MODEL_ID });

    const { generation, result: row } = await generationOf(result.id);
    expect(generation).toMatchObject({ modelId: COLOR_MODEL_ID, priceTotal: 0, status: "completed", sourceResultId: source.id });
    // В подробностях — только изменённое.
    expect(generation.params).toMatchObject({ color: { temperature: -60 }, width: 512, height: 512 });
    expect(generation.params).not.toHaveProperty("crop");
    const [user] = await testDb.current.db.select().from(users).where(eq(users.id, me.user.id));
    expect(user!.balance).toBe(300);

    const original = (await readFile(deps.config, source.originalKey))!.data;
    const before = await meanOf(original);
    const after = await meanOf((await readFile(deps.config, row.originalKey!))!.data);
    expect(after.b - after.r).toBeGreaterThan(before.b - before.r + 10);
    expect((await readFile(deps.config, source.originalKey))!.data.equals(original)).toBe(true);
    expect(events.some((event) => event.type === "result" && event.data.id === result.id)).toBe(true);

    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${generation.id}`, { headers: me.headers })).json());
    expect(details.color?.source?.id).toBe(source.id);
    expect(details.params).toMatchObject({ color: { temperature: -60 } });
  });

  it("кадр и цвет вместе — одна работа размера кадра; только кадр — обычное кадрирование", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await bluish());
    const frame = { left: 40, top: 30, width: 300, height: 200 };
    const both = await post(me, edit(source.id, { frame, color: { contrast: 30 } }));
    expect(both.status).toBe(201);
    const bothResult = imageEditResponseSchema.parse(await both.json()).result;
    expect(bothResult).toMatchObject({ width: 300, height: 200, modelId: COLOR_MODEL_ID });
    expect((await generationOf(bothResult.id)).generation.params).toMatchObject({ crop: frame, color: { contrast: 30 } });

    const cropOnly = await post(me, edit(source.id, { frame, color: { contrast: 0 } }));
    expect(cropOnly.status).toBe(201);
    expect(imageEditResponseSchema.parse(await cropOnly.json()).result).toMatchObject({ width: 300, height: 200, modelId: CROP_MODEL_ID });
  });

  it("без изменений — понятный отказ; повтор с тем же clientId — та же работа", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await bluish());
    expect((await post(me, edit(source.id, { color: {} }))).status).toBe(422);
    expect((await post(me, edit(source.id, { frame: { left: 0, top: 0, width: 640, height: 480 } }))).status).toBe(422);
    const clientId = crypto.randomUUID();
    const first = await post(me, edit(source.id, { color: { exposure: 20 } }, clientId));
    const second = await post(me, edit(source.id, { color: { exposure: 20 } }, clientId));
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(imageEditResponseSchema.parse(await second.json()).result.id).toBe(imageEditResponseSchema.parse(await first.json()).result.id);
    expect((await post(me, edit(source.id, { color: { exposure: 40 } }, clientId))).status).toBe(409);
  });

  it("чужая или удалённая картинка — «не найдена»; видео и SVG не правятся; настройки вне шкалы — отказ", async () => {
    const owner = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const source = await work(owner.user.id, await bluish());
    const color = { color: { exposure: 20 } };
    expect((await post(stranger, edit(source.id, color))).status).toBe(404);
    const deleted = await work(owner.user.id, await bluish(), { deletedAt: new Date() });
    expect((await post(owner, edit(deleted.id, color))).status).toBe(404);
    const svg = await work(owner.user.id, await bluish());
    await testDb.current.db.update(results).set({ originalKey: svg.originalKey.replace(/\.\w+$/, ".svg") }).where(eq(results.id, svg.id));
    expect((await post(owner, edit(svg.id, color))).status).toBe(422);
    const video = await work(owner.user.id, await bluish(), {
      kind: "video",
      clipKey: `${owner.user.id}/clip/video-edit-test.mp4`,
      lastFrameKey: `${owner.user.id}/frame/video-edit-test.png`,
      durationMs: 5000,
      hasAudio: false,
    });
    expect((await post(owner, edit(video.id, color))).status).toBe(422);
    expect((await post(owner, edit(source.id, { color: { exposure: 500 } }))).status).toBe(422);
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });

  it("удалённая готовая правка при идемпотентном повторе возвращает 404 earlier_deleted, а с другими параметрами — 409 idempotency_conflict", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await bluish());
    const clientId = crypto.randomUUID();
    const body = edit(source.id, { color: { exposure: 25 } }, clientId);

    const firstRes = await post(me, body);
    expect(firstRes.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await firstRes.json());
    await editSavesSettled();

    const del = await app.request(`/api/results/${result.id}`, { method: "DELETE", headers: me.headers });
    expect(del.status).toBe(200);

    // Повтор с тем же clientId возвращает отдельный код earlier_deleted, чтобы клиент мог сбросить ключ.
    const retry = await post(me, body);
    expect(retry.status).toBe(404);
    expect(await retry.json()).toMatchObject({ error: "earlier_deleted" });

    // Повтор с тем же clientId и другими параметрами — по-прежнему 409 idempotency_conflict.
    const conflict = await post(me, edit(source.id, { color: { exposure: 50 } }, clientId));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" });
  });
});
