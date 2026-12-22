import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generations, imageMasks, results } from "@server/db/schema";
import { saveResultImage } from "@server/files/index";
import { rateLimiterOf } from "@server/http/rate-limit";
import { SKY_MASK_LIMITS } from "@server/masks/area-masks";
import { readAreaMask } from "@server/masks/index";
import { imageMaskResponseSchema } from "@shared/api/image-masks";
import { referenceSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Выделения нейросетью (specs/018-image-lightroom): POST /api/image-masks. Локальная модель «Небо» (ONNX, бесплатно).
// Готовая маска переиспользуется, ограничена по частоте на пользователя, сбой сохранения — без строки, чужое — «не найдено».

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  const config = testConfig({ databaseUrl: testDb.current.url });
  ({ app, deps } = createTestApp(testDb.current.db, { config }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;

/** Пейзаж: голубое небо с волнистым горизонтом над шумной зеленью. Небо — около 42 % кадра. */
async function landscape(variant = 0) {
  const W = 640;
  const H = 426;
  const raw = Buffer.alloc(W * H * 3);
  let seed = 7 + variant;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      if (y < 180 + Math.round(25 * Math.sin(x / 40))) {
        const t = y / 200;
        raw[i] = 90 + 80 * t;
        raw[i + 1] = 150 + 60 * t;
        raw[i + 2] = 235;
      } else {
        const n = rnd() * 60;
        raw[i] = 50 + n;
        raw[i + 1] = 90 + n;
        raw[i + 2] = 30 + n / 2;
      }
    }
  }
  return sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}
const ASTRONAUT = readFileSync("tests/fixtures/images/astronaut.webp");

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
    prompt: "пейзаж",
    modelId: "gpt-image-2.5-flare",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "3:2", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now, ...patch });
  return resultId;
}

async function upload(session: Session, data: Buffer) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(data)], "photo.png", { type: "image/png" }));
  const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  expect([200, 201]).toContain(response.status);
  return referenceSchema.parse(await response.json()).id;
}

const post = (session: Session, body: unknown) => app.request("/api/image-masks", jsonRequest(session.headers, body));
const maskOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return imageMaskResponseSchema.parse(await response.json()).mask;
};
const rowsOf = (userId: string) => testDb.current.db.select().from(imageMasks).where(eq(imageMasks.userId, userId));

describe("небо — своя модель, бесплатно", () => {
  it("небо пейзажа: маска до 1024, доля как на картинке, ссылка на PNG; повтор — из хранилища", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await landscape());
    const mask = await maskOf(await post(me, { sourceResultId: source, area: "sky" }));
    expect(mask).toMatchObject({ area: "sky", status: "ready", width: 640, height: 426 });
    expect(mask.share).toBeGreaterThan(0.35);
    expect(mask.share).toBeLessThan(0.5);
    const file = await app.request(mask.url!, { headers: me.headers });
    expect(file.status).toBe(200);
    expect((await sharp(Buffer.from(await file.arrayBuffer())).metadata()).width).toBe(640);

    const again = await maskOf(await post(me, { sourceResultId: source, area: "sky" }));
    expect(again.id).toBe(mask.id);
    const rows = await rowsOf(me.user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: "local:skyseg-u2net-fp16", costUsd: "0.000000" });
  });

  it("нет неба — empty без файла: в меню его не показывать", async () => {
    const me = await loginAs(testDb.current.db);
    const mask = await maskOf(await post(me, { sourceResultId: await work(me.user.id, ASTRONAUT), area: "sky" }));
    expect(mask).toMatchObject({ status: "empty", url: null, share: 0 });
  });

  it("предмет на ровном сером фоне: фон — не небо, выделение пустое", async () => {
    const me = await loginAs(testDb.current.db);
    const studio = await sharp({ create: { width: 640, height: 426, channels: 3, background: "#c8c4bf" } })
      .composite([{ input: Buffer.from('<svg width="640" height="426"><circle cx="320" cy="213" r="110" fill="#f4efe6"/><circle cx="320" cy="213" r="80" fill="#8a5a3a"/></svg>') }])
      .png()
      .toBuffer();
    const mask = await maskOf(await post(me, { sourceResultId: await work(me.user.id, studio), area: "sky" }));
    expect(mask).toMatchObject({ status: "empty", url: null, share: 0 });
  });

  it("файл маски неба не сохранился — 502, а не падение сервера", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, await landscape(25));
    const userDir = path.resolve(deps.config.files.dir, "u", me.user.id);
    mkdirSync(userDir, { recursive: true });
    writeFileSync(path.join(userDir, "mask"), "");
    expect((await post(me, { sourceResultId: source, area: "sky" })).status).toBe(502);
    expect(await rowsOf(me.user.id)).toEqual([]);
  });

  it("тот же файл, загруженный дважды, — одна маска (узнаётся по содержимому)", async () => {
    const me = await loginAs(testDb.current.db);
    const data = await landscape(1);
    const first = await maskOf(await post(me, { referenceId: await upload(me, data), area: "sky" }));
    const second = await maskOf(await post(me, { referenceId: await upload(me, data), area: "sky" }));
    expect(second.id).toBe(first.id);
  });

  it("выделение неба ограничено по частоте на пользователя (429), но готовая маска из кэша всё равно отдаётся", async () => {
    const me = await loginAs(testDb.current.db);
    const tiny = (i: number) =>
      sharp({ create: { width: 32, height: 32, channels: 3, background: { r: (i * 17) % 256, g: (i * 31) % 256, b: (i * 47) % 256 } } })
        .png()
        .toBuffer();
    const firstSource = await work(me.user.id, await tiny(0));
    expect((await post(me, { sourceResultId: firstSource, area: "sky" })).status).toBe(200);

    // Добиваем минутный лимит пользователя до предела, затем проверяем отказ на новой картинке.
    for (let i = 1; i < SKY_MASK_LIMITS.perMinute.limit; i += 1) {
      rateLimiterOf(deps).take(`sky-mask:perMinute:${me.user.id}`, SKY_MASK_LIMITS.perMinute);
    }
    const nextSource = await work(me.user.id, await tiny(1));
    const limitedResponse = await post(me, { sourceResultId: nextSource, area: "sky" });
    expect(limitedResponse.status).toBe(429);
    expect(await limitedResponse.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(limitedResponse.headers.get("retry-after"))).toBeGreaterThan(0);

    // Уже посчитанная маска отдаётся из БД без пересчёта ONNX даже при исчерпанном лимите.
    expect((await post(me, { sourceResultId: firstSource, area: "sky" })).status).toBe(200);
  });
});

describe("чужое и неподходящее", () => {
  it("чужая, удалённая, несуществующая картинка — 404; видео — 422; убранная область subject и пустой источник — 422", async () => {
    const owner = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const source = await work(owner.user.id, await landscape(8));
    expect((await post(stranger, { sourceResultId: source, area: "sky" })).status).toBe(404);
    const deleted = await work(owner.user.id, await landscape(9), { deletedAt: new Date() });
    expect((await post(owner, { sourceResultId: deleted, area: "sky" })).status).toBe(404);
    expect((await post(owner, { sourceResultId: newId(), area: "sky" })).status).toBe(404);
    expect((await post(owner, { sourceResultId: source, area: "subject" })).status).toBe(422);
    const video = await work(owner.user.id, await landscape(10), {
      kind: "video",
      clipKey: "u/x/clip/x.mp4",
      lastFrameKey: "u/x/frame/x.webp",
      durationMs: 1000,
      hasAudio: false,
    });
    const notImage = await post(owner, { sourceResultId: video, area: "sky" });
    expect(notImage.status).toBe(422);
    expect(await notImage.json()).toMatchObject({ error: "not_image" });
    expect((await post(owner, { area: "sky" })).status).toBeGreaterThanOrEqual(400);
  });
});

describe("readAreaMask — файл маски для движка", () => {
  it("своя готовая — пиксели 8 бит; чужая, пустая, несуществующая — null", async () => {
    const me = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const sky = await maskOf(await post(me, { sourceResultId: await work(me.user.id, await landscape(11)), area: "sky" }));
    const image = await readAreaMask(deps, me.user.id, sky.id);
    expect(image).toMatchObject({ width: 640, height: 426 });
    expect(image!.data).toHaveLength(640 * 426);
    expect(image!.data[10 * 640 + 320]).toBeGreaterThan(200); // небо вверху
    expect(image!.data[400 * 640 + 320]).toBeLessThan(50); // земля внизу
    expect(await readAreaMask(deps, stranger.user.id, sky.id)).toBeNull();

    const empty = await maskOf(await post(me, { sourceResultId: await work(me.user.id, ASTRONAUT), area: "sky" }));
    expect(await readAreaMask(deps, me.user.id, empty.id)).toBeNull();
    expect(await readAreaMask(deps, me.user.id, newId())).toBeNull();
    expect(await readAreaMask(deps, me.user.id, "не-id")).toBeNull();
    const [row] = await testDb.current.db.select().from(imageMasks).where(and(eq(imageMasks.id, sky.id), eq(imageMasks.userId, me.user.id)));
    expect(row!.fileKey).toMatch(new RegExp(`^u/${me.user.id}/mask/`));
  });
});
