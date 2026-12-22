import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { editSavesSettled, editToWork } from "@server/image-edit/index";
import { newId } from "@server/db/ids";
import { generations, imageMasks, results } from "@server/db/schema";
import { fileKey, readFile, saveFile, saveResultImage } from "@server/files/index";
import { CROP_MODEL_ID } from "@shared/api/crop";
import { generationDetailsSchema } from "@shared/api/generations";
import { COLOR_MODEL_ID, imageEditResponseSchema, PROCESS_LABEL } from "@shared/api/image-edit";
import { referenceSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// «Редактор» 018 (specs/018-image-lightroom): POST /api/image-edits с рецептом — новая работа, рецепт в подробностях
// (по нему правку можно продолжить), подпись «Обработка» со стилем.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");
const photo = () => sharp(ASTRONAUT).resize(640, 480, { fit: "fill" }).png().toBuffer();

async function work(userId: string, data: Buffer) {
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
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now });
  return { id: resultId, ...saved };
}

/** Готовая маска нейросети человека (как после POST /api/image-masks): PNG 8 бит 320×240, value(x) в точках 640×480. */
async function areaMask(userId: string, value: (x: number, y: number) => number) {
  const id = newId();
  const data = Buffer.alloc(320 * 240);
  for (let y = 0; y < 240; y += 1) for (let x = 0; x < 320; x += 1) data[y * 320 + x] = value(x * 2, y * 2);
  const png = await sharp(data, { raw: { width: 320, height: 240, channels: 1 } }).png().toBuffer();
  const key = fileKey(userId, "mask", id, "png");
  await saveFile(deps.config, key, png, "image/png");
  await testDb.current.db.insert(imageMasks).values({ id, userId, sourceKey: `sha256:${id}`, area: "sky", model: "test", status: "ready", fileKey: key, width: 320, height: 240, share: 0.5 });
  return id;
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

describe("«Редактор» 018: сохранение по рецепту", () => {
  it("рецепт → новая работа, бесплатно; рецепт целиком в подробностях, откуда правка — тоже", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await work(me.user.id, await photo());
    const recipe = { v: 2, global: { temperature: 60, shadows: 30, contrast: 0 }, curve: { rgb: [[0, 0], [128, 150], [255, 255]] } };
    const response = await post(me, edit(source.id, { recipe }));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ kind: "image", status: "pending", width: 640, height: 480, modelId: COLOR_MODEL_ID });

    const { generation, result: row } = await generationOf(result.id);
    expect(generation).toMatchObject({ modelId: COLOR_MODEL_ID, priceTotal: 0, status: "completed", sourceResultId: source.id });
    // Хранится нормальный рецепт: «без изменений» (контраст 0) не пишется.
    expect(generation.params.kind !== "video" && generation.params.recipe).toEqual({ v: 2, global: { temperature: 60, shadows: 30 }, curve: { rgb: [[0, 0], [128, 150], [255, 255]] } });
    expect(generation.params).not.toHaveProperty("color");

    const before = await meanOf((await readFile(deps.config, source.originalKey))!.data);
    const after = await meanOf((await readFile(deps.config, row.originalKey!))!.data);
    expect(after.r - after.b).toBeGreaterThan(before.r - before.b + 10);

    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${generation.id}`, { headers: me.headers })).json());
    expect(details.color?.source?.id).toBe(source.id);
    expect(details.params).toMatchObject({ recipe: { global: { temperature: 60, shadows: 30 } } });
  });

  it("рецепт и кадр — одна работа размера кадра; нейтральный рецепт с кадром — обычное кадрирование; без всего — отказ", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const frame = { left: 40, top: 30, width: 300, height: 200 };
    const both = await post(me, edit(source.id, { frame, recipe: { v: 2, global: { exposure: 50 } } }));
    expect(both.status).toBe(201);
    const bothResult = imageEditResponseSchema.parse(await both.json()).result;
    expect(bothResult).toMatchObject({ width: 300, height: 200, modelId: COLOR_MODEL_ID });
    expect((await generationOf(bothResult.id)).generation.params).toMatchObject({ crop: frame, recipe: { v: 2, global: { exposure: 50 } } });

    const cropOnly = await post(me, edit(source.id, { frame, recipe: { v: 2, global: { exposure: 0 } } }));
    expect(cropOnly.status).toBe(201);
    expect(imageEditResponseSchema.parse(await cropOnly.json()).result).toMatchObject({ width: 300, height: 200, modelId: CROP_MODEL_ID });

    expect((await post(me, edit(source.id, { recipe: { v: 2 } }))).status).toBe(422);
    expect((await post(me, edit(source.id, { recipe: { v: 2, global: { exposure: 9000 } } }))).status).toBe(422);
  });

  it("со стилем и без — одна подпись «Обработка» (правка загрузки без генерации)", async () => {
    const me = await loginAs(testDb.current.db);
    const referenceId = await upload(me, await photo());
    const origin = () => ({ clientId: crypto.randomUUID(), requestHash: crypto.randomUUID() });
    const styled = await editToWork(deps, me.user.id, { referenceId }, { recipe: { v: 2, look: { id: "warm-film", amount: 80 }, global: { temperature: 14, grain: 20 } } }, origin());
    const plain = await editToWork(deps, me.user.id, { referenceId }, { recipe: { v: 2, global: { temperature: 14 } } }, origin());
    if (styled.status !== "ok" || plain.status !== "ok") throw new Error("ожидалась правка");
    expect((await generationOf(styled.resultId)).generation).toMatchObject({ prompt: PROCESS_LABEL, params: { recipe: { look: { id: "warm-film", amount: 80 } } } });
    expect((await generationOf(plain.resultId)).generation.prompt).toBe(PROCESS_LABEL);
  });

  it("выделения сохраняются: градиент и маска нейросети из своих меняют только свою часть картинки", async () => {
    const me = await loginAs(testDb.current.db);
    // Ровная серая картинка с лёгкой рябью: светлеть и темнеть есть куда.
    const gray = Buffer.alloc(640 * 480 * 3);
    for (let i = 0; i < gray.length; i += 1) gray[i] = 110 + ((i * 7919) % 23);
    const source = await work(me.user.id, await sharp(gray, { raw: { width: 640, height: 480, channels: 3 } }).png().toBuffer());
    const maskId = await areaMask(me.user.id, (x) => (x < 320 ? 0 : 255));
    const recipe = {
      v: 2,
      masks: [
        { id: "top", local: { exposure: 100 }, parts: [{ op: "add", kind: "linear", from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.3 } }] },
        { id: "right", local: { exposure: -100 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId }] },
      ],
    };
    const response = await post(me, edit(source.id, { recipe }));
    expect(response.status).toBe(201);
    const { result } = imageEditResponseSchema.parse(await response.json());
    const { generation, result: row } = await generationOf(result.id);
    expect(generation).toMatchObject({ modelId: COLOR_MODEL_ID, priceTotal: 0 });
    expect(generation.params.kind !== "video" && generation.params.recipe?.masks?.map((m) => m.id)).toEqual(["top", "right"]);

    // stats() у sharp считает по всей картинке, не по вырезке: сначала вырезать в отдельный файл.
    const brightness = async (file: Buffer, left: number, top: number) => {
      const piece = await sharp(file).extract({ left, top, width: 100, height: 60 }).removeAlpha().png().toBuffer();
      return (await sharp(piece).stats()).channels.reduce((sum, c) => sum + c.mean, 0) / 3;
    };
    const before = (await readFile(deps.config, source.originalKey))!.data;
    const after = (await readFile(deps.config, row.originalKey!))!.data;
    // Вверху слева — светлее (градиент), внизу справа — темнее (маска), внизу слева — как было.
    expect(await brightness(after, 40, 10)).toBeGreaterThan((await brightness(before, 40, 10)) + 15);
    expect(await brightness(after, 480, 380)).toBeLessThan((await brightness(before, 480, 380)) - 15);
    expect(Math.abs((await brightness(after, 40, 380)) - (await brightness(before, 40, 380)))).toBeLessThan(2);
  });

  it("чужая или несуществующая маска нейросети — 404, работа не появляется", async () => {
    const me = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await photo());
    const strangers = await areaMask(stranger.user.id, () => 255);
    const recipe = (maskId: string) => ({ v: 2, masks: [{ id: "m1", local: { exposure: 50 }, parts: [{ op: "add", kind: "ai", area: "sky", maskId }] }] });
    for (const maskId of [strangers, newId()]) {
      const response = await post(me, edit(source.id, { recipe: recipe(maskId) }));
      expect(response.status).toBe(404);
    }
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });
});
