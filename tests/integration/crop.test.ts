import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generationReferences, generations, results, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { readFile, saveResultImage } from "@server/files/index";
import { CROP_MODEL_ID, cropResponseSchema } from "@shared/api/crop";
import { generationDetailsSchema } from "@shared/api/generations";
import { referenceSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Кадрирование (specs/016-image-crop): POST /api/crops из просмотра и инструмент агента crop_image. Кадр — новая
// работа в ленте без модели и цены, пиксели ровно из оригинала, оригинал не трогается. Чужое не режется.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");

async function gradient(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    raw[i * 3] = (i % width) % 256;
    raw[i * 3 + 1] = Math.floor(i / width) % 256;
    raw[i * 3 + 2] = (i * 7) % 256;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** Человек на большом фоне — фото, где нужен крупный план. */
const portrait = async () =>
  sharp({ create: { width: 2000, height: 1500, channels: 3, background: "#6d8299" } })
    .composite([{ input: await sharp(ASTRONAUT).resize(600).png().toBuffer(), left: 1100, top: 500 }])
    .png()
    .toBuffer();

/** Готовая работа в ленте пользователя с этим файлом. */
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
    prompt: "человек на фоне неба",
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

const post = (session: Session, body: unknown) => app.request("/api/crops", jsonRequest(session.headers, body));
const body = (sourceResultId: string, frame: object, clientId: string = crypto.randomUUID()) => ({ clientId, sourceResultId, frame });

const generationOf = async (resultId: string) => {
  const [row] = await testDb.current.db
    .select({ generation: generations, result: results })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(eq(results.id, resultId));
  return row!;
};

describe("кадрирование из просмотра: POST /api/crops", () => {
  it("своя работа → новая работа ровно из пикселей кадра, бесплатно, живым событием; оригинал цел", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await work(me.user.id, await gradient(640, 480));
    const events: AppEvent[] = [];
    const stop = deps.bus.subscribe(me.user.id, (event) => events.push(event));
    const frame = { left: 100, top: 50, width: 320, height: 240 };
    const response = await post(me, body(source.id, frame));
    stop();
    expect(response.status).toBe(201);
    const { result } = cropResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ kind: "image", status: "ready", width: 320, height: 240, modelId: CROP_MODEL_ID });

    const { generation, result: row } = await generationOf(result.id);
    expect(generation).toMatchObject({ modelId: CROP_MODEL_ID, priceTotal: 0, status: "completed", sourceResultId: source.id });
    expect(generation.params).toMatchObject({ crop: frame, width: 320, height: 240 });
    const [user] = await testDb.current.db.select().from(users).where(eq(users.id, me.user.id));
    expect(user!.balance).toBe(300);

    const original = (await readFile(deps.config, source.originalKey))!.data;
    const croppedFile = (await readFile(deps.config, row.originalKey!))!.data;
    const want = await sharp(original).extract(frame).raw().toBuffer();
    expect((await sharp(croppedFile).raw().toBuffer()).equals(want)).toBe(true);
    // Оригинал не тронут.
    expect((await readFile(deps.config, source.originalKey))!.data.equals(original)).toBe(true);
    expect(events.some((event) => event.type === "result" && event.data.id === result.id)).toBe(true);

    // Подробности кадра — откуда он.
    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${generation.id}`, { headers: me.headers })).json());
    expect(details.crop?.source?.id).toBe(source.id);
  });

  it("повтор с тем же clientId — та же работа", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await gradient(300, 300));
    const clientId = crypto.randomUUID();
    const first = await post(me, body(source.id, { left: 0, top: 0, width: 100, height: 100 }, clientId));
    const second = await post(me, body(source.id, { left: 0, top: 0, width: 100, height: 100 }, clientId));
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(cropResponseSchema.parse(await second.json()).result.id).toBe(cropResponseSchema.parse(await first.json()).result.id);
    const made = await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id));
    expect(made).toHaveLength(1);
  });

  it("чужая или удалённая картинка — «не найдена», ничего не создаётся", async () => {
    const owner = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const source = await work(owner.user.id, await gradient(300, 300));
    const frame = { left: 0, top: 0, width: 100, height: 100 };
    expect((await post(stranger, body(source.id, frame))).status).toBe(404);
    const deleted = await work(owner.user.id, await gradient(300, 300), { deletedAt: new Date() });
    expect((await post(owner, body(deleted.id, frame))).status).toBe(404);
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });

  it("видео и SVG не режутся; кадр мельче предела или вся картинка — понятный отказ", async () => {
    const me = await loginAs(testDb.current.db);
    const frame = { left: 0, top: 0, width: 100, height: 100 };
    const svg = await work(me.user.id, await gradient(300, 300));
    await testDb.current.db.update(results).set({ originalKey: svg.originalKey.replace(/\.\w+$/, ".svg") }).where(eq(results.id, svg.id));
    expect((await post(me, body(svg.id, frame))).status).toBe(422);
    const video = await work(me.user.id, await gradient(300, 300), {
      kind: "video",
      clipKey: `${me.user.id}/clip/video-crop-test.mp4`,
      lastFrameKey: `${me.user.id}/frame/video-crop-test.png`,
      durationMs: 5000,
      hasAudio: false,
    });
    expect((await post(me, body(video.id, frame))).status).toBe(422);

    const source = await work(me.user.id, await gradient(300, 300));
    const tiny = await post(me, body(source.id, { left: 0, top: 0, width: 8, height: 100 }));
    expect(tiny.status).toBe(422);
    const whole = await post(me, body(source.id, { left: 0, top: 0, width: 300, height: 300 }));
    expect(whole.status).toBe(422);
    // Кадр, вылезающий за картинку, срезается по её краю.
    const over = await post(me, body(source.id, { left: 200, top: 200, width: 500, height: 500 }));
    expect(over.status).toBe(201);
    expect(cropResponseSchema.parse(await over.json()).result).toMatchObject({ width: 100, height: 100 });
  });
});
