import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Db } from "@server/db/client";
import { creditOperations, generationReferences, generations, references, results, users } from "@server/db/schema";
import { feedItemSchema } from "@shared/api/feed";
import { generationDetailsSchema } from "@shared/api/generations";
import { referenceSchema } from "@shared/api/references";
import { createTestApp } from "../helpers/app";
import { jsonRequest, videoLaunchBody, videoPlanOf } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// V4: запуск видео.
// Сервер считает всё через planVideo — ту же функцию, что и панель: списание = показанная цена.

const testDb = useTestDatabase();

type Session = Awaited<ReturnType<typeof loginAs>>;

async function setup(balance = 100_000) {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const me = await loginAs(db, { balance });
  const post = (body: unknown, session: Session = me) => app.request("/api/generations", jsonRequest(session.headers, body));
  /** Своя картинка как кадр или референс: размеры — те, что записал сервер. Цвет у каждой свой: одинаковый файл стал бы тем же референсом. */
  let uploads = 0;
  const upload = async (width: number, height: number, session: Session = me) => {
    const form = new FormData();
    const background = { r: 0x33, g: 0xaa, b: uploads++ % 256 };
    const png = await sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
    form.append("file", new File([new Uint8Array(png)], "frame.png", { type: "image/png" }));
    const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
    expect(response.status).toBe(201);
    const ref = referenceSchema.parse(await response.json());
    return { id: ref.id, width: ref.width, height: ref.height };
  };
  const details = async (id: string) => {
    const response = await app.request(`/api/generations/${id}`, { headers: me.headers });
    expect(response.status).toBe(200);
    return generationDetailsSchema.parse(await response.json());
  };
  return { db, app, deps, me, post, upload, details };
}

async function countRows(db: Db, userId: string) {
  const gens = await db.select().from(generations).where(eq(generations.userId, userId));
  const res = await db.select().from(results).where(eq(results.userId, userId));
  const ops = await db.select().from(creditOperations).where(eq(creditOperations.userId, userId));
  return { gens: gens.length, results: res.length, operations: ops.length };
}

async function balanceOf(db: Db, userId: string) {
  const [row] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
  return row!.balance;
}

const rolesOf = (db: Db, generationId: string) =>
  db
    .select({ referenceId: generationReferences.referenceId, role: generationReferences.role, position: generationReferences.position })
    .from(generationReferences)
    .where(eq(generationReferences.generationId, generationId))
    .orderBy(generationReferences.role, generationReferences.position);

describe("POST /api/generations, kind: video", () => {
  it("201: списание = planVideo(...).price.total, варианты pending — видео с ожидаемыми размерами и длительностью", async () => {
    const { db, deps, me, post } = await setup(10_000);
    const body = videoLaunchBody({ count: 2 });
    const plan = videoPlanOf(body);
    expect(plan.price.total).toBeGreaterThan(0);
    expect(plan.price.total).toBe(plan.price.perVariant * 2);

    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation).toMatchObject({ status: "queued", priceTotal: plan.price.total });
    expect(json.balance).toBe(10_000 - plan.price.total);
    expect(await balanceOf(db, me.user.id)).toBe(10_000 - plan.price.total);

    expect(json.results).toHaveLength(2);
    for (const raw of json.results) {
      const item = feedItemSchema.parse(raw);
      expect(item).toMatchObject({
        kind: "video",
        status: "pending",
        width: 480,
        height: 854,
        durationMs: 5000,
        hasAudio: null,
        clipUrl: null,
        videoUrl: null,
        thumbUrl: null,
        lastFrameReady: false,
        failure: null,
      });
    }

    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation).toMatchObject({
      kind: "video",
      modelId: "minimax-h3",
      count: 2,
      pricePerImage: plan.price.perVariant,
      priceTotal: plan.price.total,
      priceVersion: plan.price.version,
      lateWatchUntil: null,
    });
    expect(generation!.priceVersion).toMatch(/^video-/);
    expect(generation!.params).toEqual({
      kind: "video",
      mode: "text",
      duration: 5,
      resolution: "480p",
      aspect: "9:16",
      sound: "always",
      width: 480,
      height: 854,
    });
    expect(generation!.deadlineAt.getTime() - generation!.createdAt.getTime()).toBe(deps.config.videoGenerationTimeoutMs);

    const charges = await db
      .select()
      .from(creditOperations)
      .where(and(eq(creditOperations.generationId, generation!.id), eq(creditOperations.kind, "charge")));
    expect(charges.map((op) => op.amount)).toEqual([-plan.price.total]);
    const rows = await db.select().from(results).where(eq(results.generationId, generation!.id));
    expect(rows.map((row) => row.kind)).toEqual(["video", "video"]);
  });

  it("звук влияет на цену у моделей с переключателем: Veo без звука дешевле, в params — off", async () => {
    const { db, post } = await setup(10_000);
    const silent = videoLaunchBody({ modelId: "veo-3.1-fast", resolution: "720p", aspect: "16:9", duration: 4, sound: false });
    const loud = videoLaunchBody({ modelId: "veo-3.1-fast", resolution: "720p", aspect: "16:9", duration: 4, sound: true });
    expect(silent.expectedPrice).toBeLessThan(loud.expectedPrice);
    const response = await post(silent);
    expect(response.status).toBe(201);
    const json = await response.json();
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.params).toMatchObject({ kind: "video", sound: "off", duration: 4 });
  });

  it("409 price_changed при другой expectedPrice: новая цена и версия в ответе, ничего не списано", async () => {
    const { db, me, post } = await setup(10_000);
    const body = videoLaunchBody();
    const plan = videoPlanOf(body);
    const response = await post({ ...body, expectedPrice: plan.price.total - 1 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "price_changed", price: plan.price.total, priceVersion: plan.price.version });
    expect(await countRows(db, me.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
    expect(await balanceOf(db, me.user.id)).toBe(10_000);
  });

  it("402 при нехватке кредитов: ни генерации, ни списания", async () => {
    const body = videoLaunchBody();
    const start = body.expectedPrice - 1;
    const { db, me, post } = await setup(start);
    const response = await post(body);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: "insufficient_credits", balance: start, price: body.expectedPrice });
    expect(await countRows(db, me.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it("422: длительность, разрешение или пропорции вне модели, пустой запрос без первого кадра", async () => {
    const { db, me, post } = await setup(10_000);
    const cases = [
      videoLaunchBody({ duration: 20 }, {}, 1),
      videoLaunchBody({ duration: 3 }),
      videoLaunchBody({ resolution: "1080p" }),
      videoLaunchBody({ aspect: "2:1" }),
      videoLaunchBody({ modelId: "no-such-model", expectedPrice: 100 }),
      videoLaunchBody({ prompt: "   " }),
      videoLaunchBody({ count: 5, expectedPrice: 1150 }),
    ];
    for (const body of cases) {
      const response = await post(body);
      expect(response.status, JSON.stringify(body)).toBe(422);
      expect((await response.json()).error).toBe("invalid");
    }
    expect(await countRows(db, me.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it("422 по правилу модели для референсов: отказ называет правило и допустимую длительность", async () => {
    const { post, upload } = await setup(10_000);
    const image = await upload(1024, 1024);
    const refs = [{ ...image, kind: "image" as const }];
    const response = await post(
      videoLaunchBody({ modelId: "veo-3.1-fast", resolution: "720p", aspect: "16:9", duration: 4, referenceIds: [image.id] }, { references: refs }),
    );
    expect(response.status).toBe(422);
    expect((await response.json()).issues).toEqual([{ path: "duration", message: "С референсами или кадрами у этой модели длительность только 8 с" }]);
  });

  it("422: последний кадр без первого, кадр мал для модели (details.frame и rule), чужой кадр", async () => {
    const { db, me, post, upload } = await setup(10_000);
    const big = await upload(1000, 1000);
    const tiny = await upload(200, 200);

    const lastOnly = await post(videoLaunchBody({ modelId: "kling-3.0-pro", resolution: "1080p", aspect: "16:9", lastFrameId: big.id }));
    expect(lastOnly.status).toBe(422);

    const smallFirst = await post(videoLaunchBody({ firstFrameId: tiny.id }, { first: tiny }));
    expect(smallFirst.status).toBe(422);
    expect(await smallFirst.json()).toMatchObject({ error: "invalid", details: { frame: "first", rule: "min_side" } });

    const kling = { modelId: "kling-3.0-pro", resolution: "1080p", aspect: "1:1", firstFrameId: big.id, lastFrameId: tiny.id };
    const smallLast = await post(videoLaunchBody(kling, { first: big, last: tiny }));
    expect(smallLast.status).toBe(422);
    expect(await smallLast.json()).toMatchObject({ details: { frame: "last", rule: "min_side" } });

    const stranger = await loginAs(db, { balance: 10_000 });
    const theirs = await upload(1000, 1000, stranger);
    const foreign = await post(videoLaunchBody({ firstFrameId: theirs.id }, { first: theirs }));
    expect(foreign.status).toBe(422);
    const foreignRef = await post(videoLaunchBody({ modelId: "seedance-2.5", referenceIds: [theirs.id] }, { references: [theirs] }));
    expect(foreignRef.status).toBe(422);

    expect(await countRows(db, me.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it("кадр крупнее предела модели проверяется по размеру после ужатия перед отправкой: 4K у Gemini Omni (до 4096) проходит", async () => {
    const { db, post, upload } = await setup(10_000);
    const frame = await upload(1000, 558);
    // Размер, как у картинки 4K 16:9 из ленты; поставщику она уйдёт ужатой до 2048 по длинной стороне.
    await db.update(references).set({ width: 5504, height: 3072 }).where(eq(references.id, frame.id));
    const sent = { id: frame.id, width: 2048, height: 1143 };
    const response = await post(videoLaunchBody({ modelId: "gemini-omni-flash-1.1", resolution: "720p", aspect: "16:9", firstFrameId: frame.id }, { first: sent }));
    expect(response.status).toBe(201);
  });

  it("кадры сохраняются с ролями first_frame и last_frame; GET /api/generations/:id отдаёт params и frames", async () => {
    const { db, post, upload, details } = await setup(10_000);
    const first = await upload(1600, 900);
    const last = await upload(1600, 900);
    const body = videoLaunchBody(
      { modelId: "kling-3.0-pro", resolution: "1080p", aspect: "1:1", sound: false, firstFrameId: first.id, lastFrameId: last.id },
      { first, last },
    );
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    // С кадром пропорции — по кадру; Kling 3.0 Pro с кадрами размер не принимает: без width/height.
    expect(feedItemSchema.parse(json.results[0])).toMatchObject({ kind: "video", width: 1920, height: 1080, durationMs: 5000 });

    expect(await rolesOf(db, json.generation.id)).toEqual(
      expect.arrayContaining([
        { referenceId: first.id, role: "first_frame", position: 0 },
        { referenceId: last.id, role: "last_frame", position: 0 },
      ]),
    );
    expect(await rolesOf(db, json.generation.id)).toHaveLength(2);

    const shown = await details(json.generation.id);
    expect(shown).toMatchObject({
      kind: "video",
      params: { kind: "video", mode: "first-last-frames", duration: 5, resolution: "1080p", aspect: "16:9", sound: "off" },
      frames: { first: { id: first.id, source: "upload" }, last: { id: last.id, source: "upload" } },
      references: [],
    });
    expect(shown.frames!.first!.thumbUrl).toMatch(/^\/files\//);
    // Размеры кадров нужны «Повторить»: по ним панель считает цену и проверяет кадр без новой загрузки.
    expect(shown.frames).toMatchObject({
      first: { width: first.width, height: first.height },
      last: { width: last.width, height: last.height },
    });
  });

  it("референсы, которые planVideo отбрасывает, не сохраняются и цену не меняют; пустой запрос с первым кадром — можно", async () => {
    const { db, post, upload, details } = await setup(10_000);
    const first = await upload(1000, 600);
    const refs = [await upload(800, 800), await upload(800, 800)];
    // MiniMax не сочетает кадры с референсами: уходит кадр, референсы — нет.
    const body = videoLaunchBody({ prompt: "", firstFrameId: first.id, referenceIds: refs.map((r) => r.id) }, { first, references: refs });
    expect(body.expectedPrice).toBe(videoLaunchBody({}, {}).expectedPrice);
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(feedItemSchema.parse(json.results[0])).toMatchObject({ width: 854, height: 480 });

    expect(await rolesOf(db, json.generation.id)).toEqual([{ referenceId: first.id, role: "first_frame", position: 0 }]);
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.prompt).toBe("");
    expect(generation!.params).toEqual({ kind: "video", mode: "first-frame", duration: 5, resolution: "480p", aspect: "16:9", sound: "always", width: 854, height: 480 });
    const shown = await details(json.generation.id);
    expect(shown.references).toEqual([]);
    expect(shown.frames).toMatchObject({ first: { id: first.id }, last: null });
  });

  it("референсы без кадров сохраняются по порядку с ролью reference", async () => {
    const { db, post, upload, details } = await setup(10_000);
    const refs = [await upload(800, 800), await upload(900, 600)];
    const body = videoLaunchBody({ modelId: "seedance-2.5", resolution: "480p", aspect: "16:9", referenceIds: refs.map((r) => r.id) }, { references: refs });
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(await rolesOf(db, json.generation.id)).toEqual([
      { referenceId: refs[0]!.id, role: "reference", position: 0 },
      { referenceId: refs[1]!.id, role: "reference", position: 1 },
    ]);
    const shown = await details(json.generation.id);
    expect(shown.references.map((r) => r.id)).toEqual(refs.map((r) => r.id));
    expect(shown.frames).toEqual({ first: null, last: null });
    expect(shown.params).toMatchObject({ mode: "reference-images" });
  });

  it("ссылки @Image_N сверяются с референсами запуска: чужой номер или неушедший референс — 422 с понятным текстом", async () => {
    const { db, post, upload } = await setup(10_000);
    const refs = [await upload(800, 800), await upload(900, 600)];
    const base = { modelId: "seedance-2.5", resolution: "480p", aspect: "16:9", referenceIds: refs.map((r) => r.id) };

    const ok = await post(videoLaunchBody({ ...base, prompt: "@Image_2 рядом с @Image_1" }, { references: refs }));
    expect(ok.status).toBe(201);
    const id = (await ok.json()).generation.id;
    const [generation] = await db.select().from(generations).where(eq(generations.id, id));
    expect(generation!.prompt).toBe("@Image_2 рядом с @Image_1");

    const unknown = await post(videoLaunchBody({ ...base, prompt: "@Image_3 бежит" }, { references: refs }));
    expect(unknown.status).toBe(422);
    const unknownJson = await unknown.json();
    expect(unknownJson.message).toBe("@Image_3: такого референса нет — картинок в запуске: 2");
    expect(unknownJson.issues).toEqual([{ path: "prompt", message: unknownJson.message }]);

    // MiniMax с первым кадром референсы не берёт: ссылка на них никуда бы не вела.
    const first = await upload(1000, 600);
    const dropped = await post(
      videoLaunchBody({ prompt: "@Image_1 бежит", firstFrameId: first.id, referenceIds: refs.map((r) => r.id) }, { first, references: refs }),
    );
    expect(dropped.status).toBe(422);
    expect((await dropped.json()).message).toMatch(/@Image_1 не уйдёт в модель/);
  });

  it("повтор с тем же clientId → 200, та же генерация, одно списание", async () => {
    const { db, me, post } = await setup(10_000);
    const body = videoLaunchBody();
    const first = await post(body);
    expect(first.status).toBe(201);
    const again = await post(body);
    expect(again.status).toBe(200);
    const [a, b] = [await first.json(), await again.json()];
    expect(b.generation.id).toBe(a.generation.id);
    expect(b.results.map((r: { id: string }) => r.id)).toEqual(a.results.map((r: { id: string }) => r.id));
    expect(feedItemSchema.parse(b.results[0])).toMatchObject({ kind: "video", durationMs: 5000 });
    expect(await countRows(db, me.user.id)).toEqual({ gens: 1, results: 1, operations: 1 });
    expect(await balanceOf(db, me.user.id)).toBe(10_000 - body.expectedPrice);
  });

  it("два запуска при балансе на один: один 201, другой 402, баланс не уходит в минус", async () => {
    const one = videoLaunchBody();
    const { db, me, post } = await setup(one.expectedPrice + 70);
    const [a, b] = await Promise.all([post(videoLaunchBody()), post(videoLaunchBody())]);
    expect([a.status, b.status].sort()).toEqual([201, 402]);
    expect(await balanceOf(db, me.user.id)).toBe(70);
    expect((await countRows(db, me.user.id)).gens).toBe(1);
  });
});
