import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { withTransaction, type Db } from "@server/db/client";
import { creditOperations, generationReferences, generations, keySets, results, serviceSettings, users } from "@server/db/schema";
import { feedItemSchema } from "@shared/api/feed";
import { imagePriceTable } from "@shared/catalog";
import { launchGeneration, commitLaunch, prepareLaunch, requestHashOf } from "@server/generation/launch";
import { HttpError } from "@server/http/errors";
import { cipherOf, sealMcpToken } from "@server/key-sets/repo";
import { updateServiceSettings } from "@server/service-settings";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody, pricePerImage, priceTotal, videoLaunchBody, videoPlanOf } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

async function setup(balance = 10_000) {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const session = await loginAs(db, { balance });
  const post = (body: unknown) => app.request("/api/generations", jsonRequest(session.headers, body));
  return { db, app, deps, session, post };
}

async function countRows(db: Db, userId: string) {
  const gens = await db.select().from(generations).where(eq(generations.userId, userId));
  const res = await db.select().from(results).where(eq(results.userId, userId));
  const ops = await db.select().from(creditOperations).where(eq(creditOperations.userId, userId));
  return { gens: gens.length, results: res.length, operations: ops.length };
}

async function balanceOf(userId: string) {
  const [row] = await testDb.current.db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
  return row!.balance;
}

describe("POST /api/generations", () => {
  it("событие ленты о новой карточке несёт clientId запуска: вкладка узнаёт свою карточку до ответа", async () => {
    const { deps, session, post } = await setup(1000);
    const events: Array<{ type: string; data: unknown }> = [];
    const stop = deps.bus.subscribe(session.user.id, (event) => events.push(event));
    const body = launchBody({ count: 2 });
    const response = await post(body);
    expect(response.status).toBe(201);
    const { results: items } = await response.json();
    stop();
    const published = events.filter((event) => event.type === "result").map((event) => event.data as { id: string; clientId?: string });
    expect(published.map((item) => item.id).sort()).toEqual(items.map((item: { id: string }) => item.id).sort());
    expect(published.every((item) => item.clientId === body.clientId)).toBe(true);
    // В ответе запуска clientId карточкам не нужен: вкладка знает, что запускала.
    expect(items[0]).not.toHaveProperty("clientId");
  });

  it("«Авто»: без размера в параметрах, цена — как показана; «Авто» при недоступном разрешении — 422", async () => {
    const { db, post } = await setup(1000);
    const body = launchBody({ count: 1, aspect: "auto" });
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation.priceTotal).toBe(priceTotal(body));
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.params).toEqual({ quality: "low", resolution: "1K", aspect: "auto" });

    const tooBig = await post(launchBody({ count: 1, aspect: "auto", resolution: "2K" }));
    expect(tooBig.status).toBe(422);
  });

  it("«Без фона» у Seedream 5.5: в параметрах генерации и в карточке; у модели без прозрачного фона — 422", async () => {
    const { db, post } = await setup(1000);
    const body = launchBody({ modelId: "seedream-5.5", quality: undefined, background: "transparent", aspect: "1:1", count: 1 });
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation.priceTotal).toBe(priceTotal(body));
    expect(json.results[0]).toMatchObject({ transparent: true });
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.params).toMatchObject({ background: "transparent", resolution: "1K", aspect: "1:1" });

    const opaque = await (await post(launchBody({ modelId: "seedream-5.5", quality: undefined, aspect: "1:1", count: 1 }))).json();
    expect(opaque.results[0]).not.toHaveProperty("transparent");

    const unsupported = await post(launchBody({ modelId: "nano-banana-2.1", quality: undefined, background: "transparent", count: 1 }));
    expect(unsupported.status).toBe(422);
  });

  it("старый запрос Flare с Авто сохраняет явный формат 1:1 для MCP", async () => {
    const { db, post } = await setup(10_000);
    const response = await post(launchBody({ modelId: "gpt-image-2.6-flare", quality: "medium", resolution: "1K", aspect: "auto", count: 1 }));
    expect(response.status).toBe(201);
    const { generation } = await response.json();
    const [saved] = await db.select().from(generations).where(eq(generations.id, generation.id));
    expect(saved!.params).toMatchObject({ aspect: "1:1" });
  });

  it("«Без фона» у GPT Image 2.6: цена та же, что с фоном, в параметрах и карточке", async () => {
    const { db, post } = await setup(10_000);
    const plain = launchBody({ modelId: "gpt-image-2.6-flare", quality: "low", aspect: "1:1", count: 1 });
    const body = { ...plain, background: "transparent" };
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation.priceTotal).toBe(priceTotal(plain));
    expect(json.results[0]).toMatchObject({ transparent: true });
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.params).toMatchObject({ background: "transparent", quality: "low" });
  });

  it("Nano Banana 3: «Без фона» и «Авто» при 1K принимаются, цена записана; 4K с «Авто» без референсов и 8K — 422", async () => {
    const { db, post } = await setup(2000);
    const body = launchBody({ modelId: "nano-banana-3", quality: undefined, background: "transparent", aspect: "1:1", resolution: "2K", count: 1 });
    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation.priceTotal).toBe(priceTotal(body));
    expect(json.results[0]).toMatchObject({ transparent: true });
    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation!.params).toMatchObject({ background: "transparent", resolution: "2K", aspect: "1:1" });

    expect((await post(launchBody({ modelId: "nano-banana-3", quality: undefined, aspect: "auto", resolution: "1K", count: 1 }))).status).toBe(201);
    // Runware принимает resolution только с референсами: «Авто» при 4K без них — отказ, как у 2.1
    expect((await post(launchBody({ modelId: "nano-banana-3", quality: undefined, aspect: "auto", resolution: "4K", count: 1 }))).status).toBe(422);
    // 8K у нас нет, цены на него нет — тело собираем с допустимым разрешением и подменяем
    const eightK = { ...launchBody({ modelId: "nano-banana-3", quality: undefined, resolution: "2K", count: 1 }), resolution: "8K" };
    expect((await post(eightK)).status).toBe(422);
    const plain = await post(launchBody({ modelId: "nano-banana-2.1", quality: undefined, background: "transparent", count: 1 }));
    expect(plain.status).toBe(422);
  });

  it("201 сразу: генерация queued, count карточек pending нужной формы и одно списание на price_total", async () => {
    const { db, post, session } = await setup(1000);
    const body = launchBody({ count: 3, aspect: "3:4" });
    const total = priceTotal(body);

    const response = await post(body);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.generation).toMatchObject({ status: "queued", priceTotal: total });
    expect(json.balance).toBe(1000 - total);
    expect(json.results).toHaveLength(3);
    for (const item of json.results) {
      const parsed = feedItemSchema.parse(item);
      expect(parsed).toMatchObject({ status: "pending", generationId: json.generation.id, thumbUrl: null, failure: null });
      expect(parsed.height).toBeGreaterThan(parsed.width);
    }

    const [generation] = await db.select().from(generations).where(eq(generations.id, json.generation.id));
    expect(generation).toMatchObject({
      status: "queued",
      count: 3,
      pricePerImage: pricePerImage(body),
      priceTotal: total,
      priceVersion: imagePriceTable().version,
      clientId: body.clientId,
    });
    expect(generation!.params).toMatchObject({ quality: "low", resolution: "1K", aspect: "3:4" });
    expect(generation!.deadlineAt.getTime()).toBeGreaterThan(Date.now());
    expect(generation!.providerTaskId).toMatch(/^[0-9a-f-]{8}-[0-9a-f-]{4}-4/);

    const rows = await db.select().from(results).where(eq(results.generationId, generation!.id));
    expect(rows.map((r) => r.variantIndex).sort()).toEqual([0, 1, 2]);
    expect(rows.every((r) => r.status === "pending")).toBe(true);

    const ops = await db.select().from(creditOperations).where(eq(creditOperations.generationId, generation!.id));
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "charge", amount: -total, balanceAfter: 1000 - total });
  });

  it("повтор с тем же clientId → 200 и та же генерация, второго списания нет", async () => {
    const { db, post, session } = await setup(1000);
    const body = launchBody();
    const first = await (await post(body)).json();
    const again = await post(body);
    expect(again.status).toBe(200);
    const json = await again.json();
    expect(json.generation.id).toBe(first.generation.id);
    expect(json.results.map((r: { id: string }) => r.id)).toEqual(first.results.map((r: { id: string }) => r.id));
    expect(await countRows(db, session.user.id)).toEqual({ gens: 1, results: 2, operations: 1 });
    expect(await balanceOf(session.user.id)).toBe(1000 - priceTotal(body));
  });

  it("тот же clientId с другим телом → 409 idempotency_conflict, ничего не списано", async () => {
    const { db, post, session } = await setup(1000);
    const body = launchBody();
    expect((await post(body)).status).toBe(201);
    const changed = await post({ ...body, prompt: `${body.prompt} и груша` });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: "idempotency_conflict" });
    expect(await countRows(db, session.user.id)).toEqual({ gens: 1, results: 2, operations: 1 });
    // Старый клиент без kind и с другой ожидаемой ценой — тот же запуск.
    const { kind: _kind, ...withoutKind } = body as typeof body & { kind?: string };
    expect((await post({ ...withoutKind, expectedPrice: body.expectedPrice + 1 })).status).toBe(200);
  });

  it("два одновременных запроса с одним clientId создают одну генерацию и одно списание", async () => {
    const { db, post, session } = await setup(1000);
    const body = launchBody();
    const [a, b] = await Promise.all([post(body), post(body)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await countRows(db, session.user.id)).toEqual({ gens: 1, results: 2, operations: 1 });
  });

  it("402 insufficient_credits — ничего не создано и не списано", async () => {
    const body = launchBody({ count: 4 });
    const total = priceTotal(body);
    const { db, post, session } = await setup(total - 1);
    const response = await post(body);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ error: "insufficient_credits", balance: total - 1, price: total });
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
    expect(await balanceOf(session.user.id)).toBe(total - 1);
  });

  it("409 price_changed, если expectedPrice не совпал с пересчётом на сервере", async () => {
    const { db, post, session } = await setup(1000);
    const honest = launchBody();
    const response = await post({ ...honest, expectedPrice: honest.expectedPrice - 1 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "price_changed",
      price: honest.expectedPrice,
      priceVersion: imagePriceTable().version,
    });
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it.each([
    ["пустой запрос", { prompt: "   " }],
    ["неподдерживаемое качество", { quality: "ultra" }],
    ["качество у модели без качества", { modelId: "nano-banana-2.1", quality: "low" }],
    ["неподдерживаемые пропорции", { aspect: "8:1" }],
    ["count = 0", { count: 0 }],
    ["count = 5", { count: 5 }],
    ["референсов больше лимита", { referenceIds: Array.from({ length: 20 }, () => crypto.randomUUID()) }],
    ["нет clientId", { clientId: undefined }],
  ])("422 — %s", async (_name, patch) => {
    const { db, post, session } = await setup(1000);
    const response = await post({ ...launchBody(), expectedPrice: 1, ...patch });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("invalid");
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it("тело больше предела — 413 по-русски, ничего не создано и не списано", async () => {
    const { db, session, post } = await setup();
    const response = await post(launchBody({ prompt: "к".repeat(3 * 1024 * 1024) }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "too_large", message: expect.stringMatching(/^[^a-zA-Z]+$/) });
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
  });

  it("без входа — 401", async () => {
    const { app } = await setup();
    const response = await app.request("/api/generations", jsonRequest({}, launchBody()));
    expect(response.status).toBe(401);
  });
});

describe("ссылки на референсы в промпте", () => {
  it("номер без референса — 422 до списания, свой номер — запуск", async () => {
    const { post } = await setup(1000);
    const bad = await post(launchBody({ count: 1, prompt: "кот как на @Image_1" }));
    expect(bad.status).toBe(422);
    expect((await bad.json()).message).toBe("@Image_1: такого референса нет — картинок в запуске: 0");
    // Не ссылка: почта, имя без номера.
    expect((await post(launchBody({ count: 1, prompt: "пишите на a@Image_1.ru, @Image" }))).status).toBe(201);
  });
});

describe("GET /api/generations/:id", () => {
  it("своя генерация — с параметрами, вариантами и референсами", async () => {
    const { app, post, session } = await setup(1000);
    const body = launchBody({ prompt: "груша", count: 2 });
    const created = await (await post(body)).json();
    const response = await app.request(`/api/generations/${created.generation.id}`, { headers: session.headers });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({
      id: created.generation.id,
      status: "queued",
      prompt: "груша",
      modelId: "gpt-image-2.5-flare",
      count: 2,
      priceTotal: priceTotal(body),
      refunded: 0,
      error: null,
      references: [],
    });
    expect(json.params).toMatchObject({ quality: "low", resolution: "1K", aspect: "1:1", width: 1024, height: 1024 });
    expect(json.results).toHaveLength(2);
    for (const item of json.results) feedItemSchema.parse(item);
  });

  it("скрывает внутренние поля params (upscale.earlierCostUsd, retryAfterAt, studioOrigin)", async () => {
    const { db, app, post, session } = await setup(1000);
    const created = await (await post(launchBody({ prompt: "скрытые поля", count: 1 }))).json();
    const id = created.generation.id as string;

    await db
      .update(generations)
      .set({
        params: sql`${generations.params} || ${JSON.stringify({
          retryAfterAt: "2026-12-22T01:00:00.000Z",
          studioOrigin: true,
          upscale: { factor: 2, level: "4K", earlierCostUsd: 0.0504 },
        })}::jsonb`,
      })
      .where(eq(generations.id, id));

    const response = await app.request(`/api/generations/${id}`, { headers: session.headers });
    expect(response.status).toBe(200);
    const json = (await response.json()) as { params: Record<string, unknown> };
    expect(json.params.retryAfterAt).toBeUndefined();
    expect(json.params.studioOrigin).toBeUndefined();
    expect(json.params.upscale).toEqual({ factor: 2, level: "4K" });
  });

  it("чужая или несуществующая — 404", async () => {
    const { app, post } = await setup(1000);
    const created = await (await post(launchBody())).json();
    const stranger = await loginAs(testDb.current.db, { balance: 0 });
    const foreign = await app.request(`/api/generations/${created.generation.id}`, { headers: stranger.headers });
    expect(foreign.status).toBe(404);
    const missing = await app.request(`/api/generations/${crypto.randomUUID()}`, { headers: stranger.headers });
    expect(missing.status).toBe(404);
    const garbage = await app.request(`/api/generations/not-a-uuid`, { headers: stranger.headers });
    expect(garbage.status).toBe(404);
  });

  it("дубли referenceIds: [A, A] стоит как 1 референс, а не 2 (картинка и видео)", async () => {
    const { db, app, session, post } = await setup(50_000);
    const png = await sharp({ create: { width: 320, height: 320, channels: 3, background: "#4488cc" } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new File([png], "ref.png", { type: "image/png" }));
    const uploadRes = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
    expect([200, 201]).toContain(uploadRes.status);
    const refId = ((await uploadRes.json()) as { id: string }).id;

    // 1. Картинка (модель с платой за каждый референс — gpt-image-2.5-flare high)
    const oneRefBody = launchBody({
      modelId: "gpt-image-2.5-flare",
      quality: "high",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      referenceIds: [refId],
    });
    const oneRefPrice = priceTotal(oneRefBody);
    const twoRefsPrice = priceTotal({ ...oneRefBody, referenceIds: [refId, crypto.randomUUID()] });
    expect(twoRefsPrice).toBeGreaterThan(oneRefPrice);

    // Ожидаемая цена за 2 референса при дубле [A, A] отклоняется (409 price_changed с ценой за 1)
    const wrongPriceRes = await post({
      ...oneRefBody,
      clientId: crypto.randomUUID(),
      referenceIds: [refId, refId],
      expectedPrice: twoRefsPrice,
    });
    expect(wrongPriceRes.status).toBe(409);
    expect(await wrongPriceRes.json()).toMatchObject({ error: "price_changed", price: oneRefPrice });

    // С ценой за 1 референс запуск [A, A] проходит и списывает цену за 1
    const okRes = await post({
      ...oneRefBody,
      clientId: crypto.randomUUID(),
      referenceIds: [refId, refId],
      expectedPrice: oneRefPrice,
    });
    expect(okRes.status).toBe(201);
    const okJson = await okRes.json();
    expect(okJson.generation.priceTotal).toBe(oneRefPrice);
    const links = await db.select().from(generationReferences).where(eq(generationReferences.generationId, okJson.generation.id));
    expect(links.map((l) => l.referenceId)).toEqual([refId]);

    // 2. Видео с дублем [A, A]: в generation_references уходит только один референс
    const frameInput = { id: refId, width: 320, height: 320 };
    const vidBody = videoLaunchBody(
      { modelId: "kling-4.0", duration: 5, resolution: "720p", aspect: "16:9", sound: false, count: 1, referenceIds: [refId, refId] },
      { references: [frameInput] },
    );
    const vidRes = await post(vidBody);
    expect(vidRes.status).toBe(201);
    const vidJson = await vidRes.json();
    const vidLinks = await db.select().from(generationReferences).where(eq(generationReferences.generationId, vidJson.generation.id));
    expect(vidLinks.map((l) => l.referenceId)).toEqual([refId]);
  });

  it("цена генерации берётся с сервера, а не из запроса", async () => {
    const { db, post } = await setup(1000);
    const body = launchBody();
    const created = await (await post(body)).json();
    const [row] = await db
      .select()
      .from(generations)
      .where(and(eq(generations.id, created.generation.id), eq(generations.priceTotal, priceTotal(body))));
    expect(row).toBeDefined();
  });
});

describe("prepareLaunch и запуск от агента", () => {
  /** Тело без clientId и expectedPrice — то, что проверяет и оценивает prepareLaunch. */
  const draftOf = <T extends { clientId: string; expectedPrice: number }>({ clientId: _id, expectedPrice: _price, ...draft }: T) => draft;

  it("prepareLaunch считает ту же цену и параметры, что запуск, и ничего не пишет", async () => {
    const { db, deps, session } = await setup(1000);
    const body = launchBody({ count: 3, aspect: "3:4" });

    const plan = await prepareLaunch(deps, session.user.id, draftOf(body));
    expect(plan).toMatchObject({ kind: "image", priceTotal: priceTotal(body), pricePerImage: pricePerImage(body), dropped: [] });
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });

    const outcome = await launchGeneration(deps, session.user.id, { ...draftOf(body), clientId: body.clientId, expectedPrice: plan.priceTotal });
    expect(outcome.created).toBe(true);
    const [generation] = await db.select().from(generations).where(eq(generations.id, outcome.response.generation.id));
    expect(generation).toMatchObject({ params: plan.params, pricePerImage: plan.pricePerImage, priceTotal: plan.priceTotal });
  });

  it("prepareLaunch видео — цена и выбранные параметры planVideo", async () => {
    const { deps, session } = await setup(100_000);
    const body = videoLaunchBody({ duration: 6, count: 2 });
    const expected = videoPlanOf(body);
    const plan = await prepareLaunch(deps, session.user.id, draftOf(body));
    expect(plan).toMatchObject({ kind: "video", priceTotal: expected.price.total, pricePerImage: expected.price.perVariant });
    expect(plan.params).toMatchObject({ kind: "video", duration: expected.chosen.duration, resolution: "480p", aspect: "9:16" });
  });

  it("prepareLaunch отказывает так же, как запуск: неверные параметры — 422 с причинами", async () => {
    const { deps, session } = await setup(1000);
    await expect(prepareLaunch(deps, session.user.id, draftOf(launchBody({ aspect: "8:1", expectedPrice: 1 })))).rejects.toMatchObject({
      status: 422,
      code: "invalid",
      extra: { issues: [expect.objectContaining({ path: "aspect" })] },
    });
  });

  it("повтор того же clientId — та же генерация без второго списания", async () => {
    const { db, deps, session } = await setup(1000);
    const body = launchBody();
    const first = await launchGeneration(deps, session.user.id, body);
    const again = await launchGeneration(deps, session.user.id, body);
    expect(again).toMatchObject({ created: false, response: { generation: { id: first.response.generation.id } } });
    const [generation] = await db.select().from(generations).where(eq(generations.id, first.response.generation.id));
    expect(await countRows(db, session.user.id)).toEqual({ gens: 1, results: 2, operations: 1 });
  });

  it("prepareImage: дубли referenceIds корректно перенумеровывают @Image_N", async () => {
    const { app, deps, session } = await setup(10_000);
    const upload = async (color: string) => {
      const png = await sharp({ create: { width: 160, height: 160, channels: 3, background: color } }).png().toBuffer();
      const form = new FormData();
      form.append("file", new File([png], "ref.png", { type: "image/png" }));
      const res = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
      return ((await res.json()) as { id: string }).id;
    };
    const [a, b] = [await upload("#a33"), await upload("#3a3")];

    const dupPlan = await prepareLaunch(deps, session.user.id, {
      kind: "image",
      prompt: "соедини @Image_3 и @Image_2",
      modelId: "gpt-image-2.6-sunburst",
      quality: "low",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      referenceIds: [a, a, b],
    });
    expect(dupPlan.prompt).toBe("соедини @Image_2 и @Image_1");
  });

  it("F5: блокировка пользователя перед транзакцией commitLaunch отклоняет запуск без списания", async () => {
    const { db, deps, session } = await setup(5_000);
    const body = launchBody({ count: 1, prompt: "тест гонки" });
    const { clientId: _c, expectedPrice: _p, ...asked } = body;
    const plan = await prepareLaunch(deps, session.user.id, asked);

    await db.update(users).set({ priceMarkup: plan.client.markup, access: "blocked" }).where(eq(users.id, session.user.id));

    await expect(
      commitLaunch(deps, session.user.id, plan, {
        clientId: crypto.randomUUID(),
        requestHash: requestHashOf(asked),
        modelId: body.modelId,
        count: body.count,
      }),
    ).rejects.toSatisfy((error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "access_blocked");

    const afterBlock = await countRows(db, session.user.id);
    expect(afterBlock.gens).toBe(0);
    expect(afterBlock.operations).toBe(0);
    const [u] = await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id));
    expect(u!.balance).toBe(5_000);
  });

  it("Audit8 F1: изменение переопределённой цены ElevenLabs (в т.ч. при персональной наценке) между prepare и commitLaunch возвращает 409 price_changed с новой ценой", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs" });
    const keySetId = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values({
      id: keySetId,
      name: "EL Pricing Race",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof-pricing-race",
      elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-pricing-race/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "tok-pricing-race"),
      elevenlabsMcpLastStatus: "connected",
    });
    const { deps } = createTestApp(db, { config });
    const session = await loginAs(db, { balance: 10_000, keySetId });
    await db.update(users).set({ priceMarkup: 1.5 }).where(eq(users.id, session.user.id));

    try {
      // 1. Картинка ElevenLabs + смена elevenlabsPrices override при персональной наценке пользователя
      const imgDraft = {
        kind: "image" as const,
        prompt: "кот на пляже",
        modelId: "gpt-image-2.6-sunburst",
        quality: "low",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        referenceIds: [] as string[],
      };
      const imgPlan = await prepareLaunch(deps, session.user.id, imgDraft);
      await updateServiceSettings(db, {
        elevenlabsOverrides: {
          images: {
            "gpt-image-2.6-sunburst": {
              credits: { low: { "1K": { "*": 5000 } } },
              perReferenceCredits: 75,
            },
          },
        },
      });

      let imgErr: unknown;
      try {
        await commitLaunch(deps, session.user.id, imgPlan, {
          clientId: crypto.randomUUID(),
          requestHash: requestHashOf(imgDraft),
          modelId: imgDraft.modelId,
          count: imgDraft.count,
        });
      } catch (error) {
        imgErr = error;
      }
      expect(imgErr).toBeInstanceOf(HttpError);
      expect((imgErr as HttpError).status).toBe(409);
      expect((imgErr as HttpError).code).toBe("price_changed");
      expect((imgErr as HttpError).extra?.price).toBeGreaterThan(imgPlan.priceTotal);
      expect((imgErr as HttpError).extra?.priceVersion).not.toBe(imgPlan.priceVersion);
      expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
      expect(await balanceOf(session.user.id)).toBe(10_000);

      // 2. Видео ElevenLabs + смена elevenlabsPrices override при персональной наценке
      const vidDraft = {
        kind: "video" as const,
        prompt: "волны океана",
        modelId: "veo-3.1-fast",
        duration: 4,
        resolution: "720p",
        aspect: "16:9",
        sound: false,
        count: 1,
        referenceIds: [] as string[],
      };
      const vidPlan = await prepareLaunch(deps, session.user.id, vidDraft);
      await updateServiceSettings(db, {
        elevenlabsOverrides: {
          videos: {
            "veo-3.1-fast-generate-001": [
              { resolution: "720p", sound: false, creditsPerSecond: 1212 },
              { resolution: "720p", sound: true, creditsPerSecond: 1818 },
            ],
          },
        },
      });

      let vidErr: unknown;
      try {
        await commitLaunch(deps, session.user.id, vidPlan, {
          clientId: crypto.randomUUID(),
          requestHash: requestHashOf(vidDraft),
          modelId: vidDraft.modelId,
          count: vidDraft.count,
        });
      } catch (error) {
        vidErr = error;
      }
      expect(vidErr).toBeInstanceOf(HttpError);
      expect((vidErr as HttpError).status).toBe(409);
      expect((vidErr as HttpError).code).toBe("price_changed");
      expect((vidErr as HttpError).extra?.price).toBeGreaterThan(vidPlan.priceTotal);
      expect((vidErr as HttpError).extra?.priceVersion).not.toBe(vidPlan.priceVersion);
      expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
      expect(await balanceOf(session.user.id)).toBe(10_000);
    } finally {
      await updateServiceSettings(db, { elevenlabsOverrides: {} });
    }
  });

  it("Audit8 F3: если clock продвинулся за accessUntil во время ожидания блокировки users FOR UPDATE, commitLaunch отказывает с access_expired без списания", async () => {
    const db = testDb.current.db;
    const clock = createManualClock(new Date("2026-12-22T10:00:00.000Z"));
    const { deps } = createTestApp(db, { clock });
    const session = await loginAs(db, { balance: 5_000 });
    await db.update(users).set({ accessUntil: new Date(clock.ms() + 10_000) }).where(eq(users.id, session.user.id));

    const body = launchBody({ count: 1, prompt: "проверка свежего now" });
    const { clientId: _c, expectedPrice: _p, ...asked } = body;
    const plan = await prepareLaunch(deps, session.user.id, asked);

    let lockAcquired!: () => void;
    const locked = new Promise<void>((resolve) => (lockAcquired = resolve));
    let releaseLock!: () => void;
    const hold = new Promise<void>((resolve) => (releaseLock = resolve));

    const holder = withTransaction(db, async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, session.user.id)).for("update");
      lockAcquired();
      await hold;
    });

    await locked;
    const launchPromise = commitLaunch(deps, session.user.id, plan, {
      clientId: crypto.randomUUID(),
      requestHash: requestHashOf(asked),
      modelId: body.modelId,
      count: body.count,
    });

    // Ждём, пока commitLaunch дойдёт до ожидания блокировки users FOR UPDATE, затем переводим часы за accessUntil
    await new Promise((r) => setTimeout(r, 80));
    clock.advance(15_000);
    releaseLock();
    await holder;

    await expect(launchPromise).rejects.toSatisfy(
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "access_expired",
    );
    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
    expect(await balanceOf(session.user.id)).toBe(5_000);
  });

  it("Audit9 F2: commitLaunch отклоняет MCP-запуск с 503 unavailable, если elevenlabsMcpLastStatus стал pending", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs" });
    const keySetId = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Pending Block",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof-pending-1",
      elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-pending-1/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "tok-old"),
      elevenlabsMcpLastStatus: "connected",
    });
    const { deps } = createTestApp(db, { config });
    const session = await loginAs(db, { balance: 10_000, keySetId });

    const draft = {
      kind: "image" as const,
      prompt: "кот на крыше",
      modelId: "gpt-image-2.6-sunburst",
      quality: "low",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      referenceIds: [] as string[],
    };
    const plan = await prepareLaunch(deps, session.user.id, draft);

    // Админ начинает переподключение MCP: статус становится pending до отзыва старого токена
    await db.update(keySets).set({ elevenlabsMcpLastStatus: "pending" }).where(eq(keySets.id, keySetId));

    await expect(
      commitLaunch(deps, session.user.id, plan, {
        clientId: crypto.randomUUID(),
        requestHash: requestHashOf(draft),
        modelId: draft.modelId,
        count: draft.count,
      }),
    ).rejects.toSatisfy((error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable");

    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
    expect(await balanceOf(session.user.id)).toBe(10_000);
  });

  it("Audit12 Task3: commitLaunch отклоняет MCP-запуск с 503 unavailable при error/quarantined/disconnected, но адаптер набора остаётся для уже запущенных задач", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs" });
    const keySetId = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values({
      id: keySetId,
      name: "MCP Degraded Block",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof-degraded-1",
      elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-degraded-1/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "tok-degraded"),
      elevenlabsMcpLastStatus: "connected",
    });
    const { deps } = createTestApp(db, { config });
    const session = await loginAs(db, { balance: 10_000, keySetId });

    const draft = {
      kind: "image" as const,
      prompt: "горы на рассвете",
      modelId: "gpt-image-2.6-sunburst",
      quality: "low",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      referenceIds: [] as string[],
    };
    const plan = await prepareLaunch(deps, session.user.id, draft);

    const { createKeySetRegistry } = await import("@server/key-sets/registry");
    const registry = createKeySetRegistry({ config, db });

    for (const degraded of ["error", "quarantined", "disconnected"] as const) {
      await db.update(keySets).set({ elevenlabsMcpLastStatus: degraded }).where(eq(keySets.id, keySetId));
      registry.invalidate(keySetId);

      // Каталог закрыт для новых запусков
      expect(await registry.access(keySetId)).toEqual({});
      // commitLaunch отклоняет запуск до списания
      await expect(
        commitLaunch(deps, session.user.id, plan, {
          clientId: crypto.randomUUID(),
          requestHash: requestHashOf(draft),
          modelId: draft.modelId,
          count: draft.count,
        }),
      ).rejects.toSatisfy((error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable");

      // Адаптер для уже запущенных задач не отключается
      await registry.load([keySetId]);
      expect(registry.adapter("elevenlabs", keySetId)).toBeDefined();
    }

    expect(await countRows(db, session.user.id)).toEqual({ gens: 0, results: 0, operations: 0 });
    expect(await balanceOf(session.user.id)).toBe(10_000);
  });

  it("Audit9 F6 + F8: удалённая ячейка цены между prepare и commitLaunch и overflow цены отдают 503 unavailable, а минимальная наценка не даёт 0 кредитов", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs" });
    const keySetId = crypto.randomUUID();
    const cipher = cipherOf(config);
    await db.insert(keySets).values({
      id: keySetId,
      name: "EL Price Edge",
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: "prof-price-edge",
      elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-price-edge/mcp",
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "tok-price-edge"),
      elevenlabsMcpLastStatus: "connected",
    });
    const { deps } = createTestApp(db, { config });
    const session = await loginAs(db, { balance: 10_000, keySetId });

    const draft = {
      kind: "image" as const,
      prompt: "проверка цены",
      modelId: "gpt-image-2.6-sunburst",
      quality: "low",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      referenceIds: [] as string[],
    };

    try {
      // 1. F6: между prepare и commitLaunch пересчёт цены бросает ошибку (исчезла ячейка цены) → 503 unavailable, не 500
      const planMissingCell = await prepareLaunch(deps, session.user.id, draft);
      await updateServiceSettings(db, {
        elevenlabsOverrides: { images: {
          "gpt-image-2.6-sunburst": { credits: { low: { "1K": { "1:1": 222 } } }, perReferenceCredits: 1 },
        } },
      });
      const planWithBrokenRecalc = {
        ...planMissingCell,
        priceAtSettings: () => {
          throw new Error("Нет цены: ячейка удалена");
        },
      };
      await expect(
        commitLaunch(deps, session.user.id, planWithBrokenRecalc, {
          clientId: crypto.randomUUID(),
          requestHash: requestHashOf(draft),
          modelId: draft.modelId,
          count: draft.count,
        }),
      ).rejects.toSatisfy((error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable");

      // 2. F8 (overflow): экстремальная ставка > MAX_CREDITS_INT → 503 unavailable, а не 500 от PG integer out of range
      await updateServiceSettings(db, {
        priceMarkup: 100,
        elevenlabsOverrides: {
          images: {
            "gpt-image-2.6-sunburst": {
              credits: { low: { "1K": { "1:1": 2_100_000_000 } } },
              perReferenceCredits: 1,
            },
          },
        },
      });
      await expect(prepareLaunch(deps, session.user.id, draft)).rejects.toSatisfy(
        (error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable",
      );

      // 3. F8 (крошечная наценка): priceMarkup = 0.01 и ставка 1 не превращают платную генерацию в 0 кредитов
      await updateServiceSettings(db, {
        priceMarkup: 0.01,
        elevenlabsOverrides: {
          images: {
            "gpt-image-2.6-sunburst": {
              credits: { low: { "1K": { "1:1": 1 } } },
              perReferenceCredits: 1,
            },
          },
        },
      });
      const tinyPlan = await prepareLaunch(deps, session.user.id, draft);
      expect(tinyPlan.pricePerImage).toBe(1);
      expect(tinyPlan.priceTotal).toBe(1);
    } finally {
      await updateServiceSettings(db, { priceMarkup: 1, elevenlabsOverrides: {} });
    }
  });

  it("Audit10 F5 + F10: prepareVideo при неполных видеоставках возвращает 503 unavailable; commitLaunch создаёт global в service_settings на пустой базе", async () => {
    const db = testDb.current.db;
    const config = testConfig({ imageProvider: "elevenlabs" });
    const cipher = cipherOf(config);
    const keySetId = crypto.randomUUID();
    await db.insert(keySets).values({
      id: keySetId,
      name: `EL video F5 ${keySetId.slice(0, 6)}`,
      enabled: true,
      elevenlabsMode: "mcp",
      elevenlabsMcpProfileId: `prof-f5-${keySetId.slice(0, 6)}`,
      elevenlabsMcpUrl: `http://127.0.0.1:19999/api/profiles/prof-f5-${keySetId.slice(0, 6)}/mcp`,
      elevenlabsMcpToken: sealMcpToken(cipher, keySetId, "tok-f5"),
      elevenlabsMcpLastStatus: "connected",
    });
    const { deps } = createTestApp(db, { config });
    const session = await loginAs(db, { balance: 100_000, keySetId });
    await db.update(users).set({ priceMarkup: null }).where(eq(users.id, session.user.id));

    const vidDraft = {
      kind: "video" as const,
      prompt: "волны",
      modelId: "veo-3.1-fast",
      duration: 4,
      resolution: "720p",
      aspect: "16:9",
      sound: false,
      count: 1,
      referenceIds: [] as string[],
    };

    try {
      // 1. F5: админ оставил в переопределении только sound: true, запрос с sound: false → 503 unavailable (не 500)
      await updateServiceSettings(db, {
        elevenlabsOverrides: {
          videos: {
            "veo-3.1-fast-generate-001": [{ resolution: "720p", sound: true, creditsPerSecond: 1000 }],
          },
        },
      });
      await expect(prepareLaunch(deps, session.user.id, vidDraft)).rejects.toSatisfy(
        (error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable",
      );

      // Также проверяем priceAtSettings при неполном переопределении в commitLaunch
      await updateServiceSettings(db, { elevenlabsOverrides: {} });
      const okPlan = await prepareLaunch(deps, session.user.id, vidDraft);
      await updateServiceSettings(db, {
        elevenlabsOverrides: {
          videos: {
            "veo-3.1-fast-generate-001": [{ resolution: "720p", sound: true, creditsPerSecond: 1000 }],
          },
        },
      });
      await expect(
        commitLaunch(deps, session.user.id, okPlan, {
          clientId: crypto.randomUUID(),
          requestHash: requestHashOf(vidDraft),
          modelId: vidDraft.modelId,
          count: vidDraft.count,
        }),
      ).rejects.toSatisfy((error: unknown) => error instanceof HttpError && error.status === 503 && error.code === "unavailable");

      // 2. F10: удаляем строку global из service_settings → commitLaunch создаёт её сам и успешно запускает генерацию
      await updateServiceSettings(db, { priceMarkup: 1, elevenlabsOverrides: {} });
      const freshPlan = await prepareLaunch(deps, session.user.id, vidDraft);
      await db.delete(serviceSettings).where(eq(serviceSettings.id, "global"));
      const [before] = await db.select().from(serviceSettings).where(eq(serviceSettings.id, "global"));
      expect(before).toBeUndefined();

      const outcome = await commitLaunch(deps, session.user.id, freshPlan, {
        clientId: crypto.randomUUID(),
        requestHash: requestHashOf(vidDraft),
        modelId: vidDraft.modelId,
        count: vidDraft.count,
      });
      expect(outcome.created).toBe(true);
      const [after] = await db.select().from(serviceSettings).where(eq(serviceSettings.id, "global"));
      expect(after).toBeDefined();
      expect(after!.priceMarkup).toBe(1);
    } finally {
      await updateServiceSettings(db, { priceMarkup: 1, elevenlabsOverrides: {} });
    }
  });
});
