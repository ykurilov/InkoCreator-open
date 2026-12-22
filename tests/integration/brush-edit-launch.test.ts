import { and, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { editMargins, distanceToArea } from "@server/brush-edit/pixels";
import { withTransaction } from "@server/db/client";
import { creditOperations, generations, results, users } from "@server/db/schema";
import { readFile } from "@server/files/index";
import { createGenerationJobs } from "@server/generation/jobs";
import { createFakeProvider } from "@server/providers/fake";
import { feedItemSchema, feedPageSchema } from "@shared/api/feed";
import { editPriceOf, NOTES_LABEL } from "@shared/brush-edit";
import type { Annotation } from "@shared/photo-edit/annotations";
import { drawableAnnotations } from "@server/image-edit/annotate";
import { imagePriceTable } from "@shared/catalog";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { lostCommitDb } from "../helpers/lost-commit";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { DEFAULT_PRICE_MARKUP } from "@server/service-settings";
import { useTestDatabase } from "./setup/db";

const PRICE_TABLE = imagePriceTable();

// «Править кистью» (specs/015-brush-edit): POST /api/edits — работа в generations со ссылкой на оригинал, склейка
// результата на сервере.

const testDb = useTestDatabase();
const START_BALANCE = 10_000;
const SIDE = 128;
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await testDb.current.db
    .update(generations)
    .set({ status: "failed" })
    .where(inArray(generations.status, ["queued", "submitting", "running"]));
});

/** Маска: закрашен прямоугольник в центре оригинала 128×128 (координаты — в долях стороны). */
async function maskDataUri(width = SIDE, height = SIDE, rect = { x0: 0.375, y0: 0.375, x1: 0.625, y1: 0.625 }, empty = false) {
  const data = new Uint8Array(width * height);
  if (!empty) {
    for (let y = Math.round(rect.y0 * height); y < Math.round(rect.y1 * height); y++) {
      for (let x = Math.round(rect.x0 * width); x < Math.round(rect.x1 * width); x++) data[y * width + x] = 255;
    }
  }
  const png = await sharp(Buffer.from(data), { raw: { width, height, channels: 1 } }).png().toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const timers = createManualTimers(clock);
  const fake = createFakeProvider({ delayMs: 1000, now: () => clock.ms() });
  const config = testConfig({ generationTimeoutMs: 60_000 });
  const { app, deps } = createTestApp(db, { clock, config });
  const session = await loginAs(db, { balance: START_BALANCE });
  const jobs = createGenerationJobs({ ...deps, provider: fake, timers });
  stops.push(() => jobs.stop());

  async function settle() {
    jobs.kick();
    await jobs.idle();
    for (let i = 0; i < 5 && timers.pending().length > 0; i++) {
      timers.fireNext();
      await jobs.idle();
    }
  }

  async function readySource(patch: Parameters<typeof launchBody>[0] = {}) {
    const response = await app.request("/api/generations", jsonRequest(session.headers, launchBody({ count: 1, ...patch })));
    expect(response.status).toBe(201);
    const json = await response.json();
    await settle();
    const [result] = await db.select().from(results).where(eq(results.generationId, json.generation.id));
    expect(result!.status).toBe("ready");
    return result!;
  }

  async function body(sourceResultId: string, patch: Record<string, unknown> = {}) {
    const draft = {
      sourceResultId,
      prompt: "добавь красную шляпу",
      modelId: "gpt-image-2.6-sunburst",
      quality: "low",
      resolution: "1K",
      count: 1,
      keepRest: true,
      mask: await maskDataUri(),
      ...patch,
    };
    const references = Array.isArray(patch.referenceIds) ? patch.referenceIds.length : 0;
    const price = editPriceOf(
      { ...draft, references, source: { width: SIDE, height: SIDE } } as Parameters<typeof editPriceOf>[0],
      DEFAULT_PRICE_MARKUP,
      PRICE_TABLE,
    );
    const expectedPrice = "expectedPrice" in patch ? (patch.expectedPrice as number) : price!;
    return { clientId: crypto.randomUUID(), ...draft, expectedPrice };
  }

  /** Референс из «С компьютера»: однотонная картинка 160×160. */
  async function uploadReference(color = "#3a6") {
    const png = await sharp({ create: { width: 160, height: 160, channels: 3, background: color } }).png().toBuffer();
    const form = new FormData();
    form.append("file", new File([png], "ref.png", { type: "image/png" }));
    const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
    expect(response.ok).toBe(true);
    return ((await response.json()) as { id: string }).id;
  }

  const post = (payload: unknown) => app.request("/api/edits", jsonRequest(session.headers, payload));
  const balance = async () => (await db.select({ balance: users.balance }).from(users).where(eq(users.id, session.user.id)))[0]!.balance;
  const generation = async (id: string) => (await db.select().from(generations).where(eq(generations.id, id)))[0]!;
  const variants = async (id: string) => db.select().from(results).where(eq(results.generationId, id));
  const refunds = async (id: string) =>
    db.select().from(creditOperations).where(and(eq(creditOperations.generationId, id), eq(creditOperations.kind, "refund")));
  return { db, app, deps, config, session, fake, settle, readySource, uploadReference, body, post, balance, generation, variants, refunds };
}

/** Точки картинки RGBA. */
async function pixels(config: Parameters<typeof readFile>[0], key: string) {
  const file = await readFile(config, key);
  const { data, info } = await sharp(file!.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

describe("POST /api/edits: запуск", () => {
  it("GPT Image 2.6 — копия с пометкой: списывает показанную цену, работа со ссылкой на оригинал, оригинал первым референсом", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await t.body(source.id);
    expect(payload.expectedPrice).toBeGreaterThan(0);
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.balance).toBe(before - payload.expectedPrice);
    const card = feedItemSchema.parse(json.results[0]);
    expect(card).toMatchObject({ status: "pending", modelId: "gpt-image-2.6-sunburst", prompt: "добавь красную шляпу" });

    const row = await t.generation(json.generation.id);
    expect(row).toMatchObject({ kind: "image", sourceResultId: source.id, provider: "elevenlabs", count: 1 });
    expect(row.params).toMatchObject({ aspect: "1:1", resolution: "1K", quality: "low", edit: { keepRest: true } });
    expect(row.params).not.toHaveProperty("edit.route");

    await t.settle();
    const task = t.fake.submitted.at(-1)!;
    expect(task.kind ?? "image").toBe("image");
    if (task.kind === "video") throw new Error("не картинка");
    // GPT правит по копии с пометкой, как остальные: по маске хуже (живые проверки 20.11.2026).
    expect(task.references).toHaveLength(2);
    expect(task).not.toHaveProperty("mask");
    expect(task.prompt).toMatch(/red overlay/);
    expect(task.prompt).toContain("добавь красную шляпу");
    const [ref, marked] = await Promise.all(task.references.map((r) => sharp(Buffer.from(r.dataUri!.split(",")[1]!, "base64")).metadata()));
    expect([marked!.width, marked!.height]).toEqual([ref!.width, ref!.height]);
  });

  it("Seedream 5.5 — оригинал и копия с пометкой, английская приписка к запросу", async () => {
    const t = await setup();
    const source = await t.readySource();
    const response = await t.post(await t.body(source.id, { modelId: "seedream-5.5", quality: undefined }));
    expect(response.status).toBe(201);
    await t.settle();
    const task = t.fake.submitted.at(-1)!;
    if (task.kind === "video") throw new Error("не картинка");
    expect(task.references).toHaveLength(2);
    expect(task).not.toHaveProperty("mask");
    expect(task.prompt).toMatch(/Image 1/);
    expect(task.prompt).toContain("добавь красную шляпу");
  });

  it("склейка: дальше предела роста области и шва — пиксель в пиксель оригинал, внутри — результат модели", async () => {
    const t = await setup();
    const source = await t.readySource();
    // Два варианта: у подделки второй — другая картинка, внутри области видна разница.
    const json = await (await t.post(await t.body(source.id, { count: 2 }))).json();
    await t.settle();
    const done = await t.variants(json.generation.id);
    expect(done.every((v) => v.status === "ready")).toBe(true);
    const original = await pixels(t.config, source.originalKey!);
    const mask = new Uint8Array(SIDE * SIDE);
    for (let y = 48; y < 80; y++) for (let x = 48; x < 80; x++) mask[y * SIDE + x] = 1;
    const distance = distanceToArea(mask, SIDE, SIDE);
    // Область склейки может дорасти до вылезшего за край предмета, но не дальше `grow`; за ним и швом — оригинал.
    const { margin, feather, grow } = editMargins(SIDE, SIDE);
    let insideDiffers = 0;
    for (const variant of done) {
      const out = await pixels(t.config, variant.originalKey!);
      expect([out.width, out.height]).toEqual([SIDE, SIDE]);
      expect(variant.mime).toBe("image/png");
      let changedOutside = 0;
      for (let i = 0; i < SIDE * SIDE; i++) {
        const same = [0, 1, 2, 3].every((c) => out.data[i * 4 + c] === original.data[i * 4 + c]);
        if (distance[i]! > grow + margin + feather && !same) changedOutside++;
        if (mask[i] && !same) insideDiffers++;
      }
      expect(changedOutside).toBe(0);
    }
    expect(insideDiffers).toBeGreaterThan(0);
  });

  it("галочка выключена — результат модели без склейки", async () => {
    const t = await setup();
    const source = await t.readySource();
    const json = await (await t.post(await t.body(source.id, { count: 2, keepRest: false }))).json();
    await t.settle();
    const [, second] = (await t.variants(json.generation.id)).sort((a, b) => a.variantIndex - b.variantIndex);
    const original = await pixels(t.config, source.originalKey!);
    const out = await pixels(t.config, second!.originalKey!);
    let changed = 0;
    for (let i = 0; i < 10 * SIDE; i++) if (out.data[i * 4] !== original.data[i * 4]) changed++;
    expect(changed).toBeGreaterThan(0);
  });
});

/** Задача картинки, отправленная поставщику последней. */
function lastImageTask(t: Awaited<ReturnType<typeof setup>>) {
  const task = t.fake.submitted.at(-1)!;
  if (task.kind === "video") throw new Error("не картинка");
  return task;
}

/** Цвет середины картинки из data URI. */
async function centerColor(dataUri: string) {
  const { data, info } = await sharp(Buffer.from(dataUri.split(",")[1]!, "base64")).raw().toBuffer({ resolveWithObject: true });
  const i = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}

describe("POST /api/edits: референсы", () => {
  it("GPT: оригинал и копия с пометкой, затем референсы человека; запрос говорит, что картинки 3+ — образцы; цена с ними", async () => {
    const t = await setup();
    const source = await t.readySource();
    const referenceIds = [await t.uploadReference("#00ff00"), await t.uploadReference("#0000ff")];
    const payload = await t.body(source.id, { referenceIds });
    const withoutRefs = await t.body(source.id);
    expect(payload.expectedPrice).toBeGreaterThan(withoutRefs.expectedPrice);
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(4);
    const [green, blue] = await Promise.all([centerColor(task.references[2]!.dataUri!), centerColor(task.references[3]!.dataUri!)]);
    expect(green[1]).toBeGreaterThan(200);
    expect(blue[2]).toBeGreaterThan(200);
    expect(task.prompt).toMatch(/Images 3 and 4/);
    expect(task.prompt).toContain("добавь красную шляпу");
  });

  it("пометка (Seedream): оригинал, копия с пометкой, затем референсы; запрос — с третьей картинки", async () => {
    const t = await setup();
    const source = await t.readySource();
    const referenceIds = [await t.uploadReference("#00ff00")];
    const response = await t.post(await t.body(source.id, { modelId: "seedream-5.5", quality: undefined, referenceIds }));
    expect(response.status).toBe(201);
    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(3);
    expect((await centerColor(task.references[2]!.dataUri!))[1]).toBeGreaterThan(200);
    expect(task.prompt).toMatch(/Image 3 is/);
  });

  it("больше, чем модель возьмёт вместе со служебными картинками, — 422 у referenceIds, ничего не списано", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const referenceIds = await Promise.all(Array.from({ length: 9 }, (_, i) => t.uploadReference(`#${(i * 25).toString(16).padStart(2, "0")}8040`)));
    // Seedream 5.5 берёт 10: оригинал и копия с пометкой + 8 референсов.
    const payload = await t.body(source.id, { modelId: "seedream-5.5", quality: undefined, referenceIds, expectedPrice: 0 });
    const response = await t.post(payload);
    expect(response.status).toBe(422);
    const json = await response.json();
    expect(JSON.stringify(json)).toMatch(/referenceIds/);
    expect(JSON.stringify(json)).toMatch(/8/);
    expect(await t.balance()).toBe(before);
  });

  it("дубликаты referenceIds дедуплицируются до лимита, расчёта цены и вставки в generation_references", async () => {
    const t = await setup();
    const source = await t.readySource();
    const refId = await t.uploadReference("#00ff00");
    const oneRef = await t.body(source.id, { referenceIds: [refId] });
    const response = await t.post({ ...oneRef, referenceIds: [refId, refId, refId], expectedPrice: oneRef.expectedPrice });
    expect(response.status).toBe(201);
    await t.settle();
    const task = lastImageTask(t);
    // Оригинал + копия с пометкой + ровно 1 уникальный референс (а не 3)
    expect(task.references).toHaveLength(3);
  });
});

describe("POST /api/edits: «Убрать»", () => {
  it("без текста: модель получает английскую инструкцию на удаление, карточка — понятную подпись, склейка как у правки", async () => {
    const t = await setup();
    const source = await t.readySource();
    const payload = await t.body(source.id, { action: "remove", prompt: "" });
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.results[0].prompt).toBe("Убрать выделенное");
    const row = await t.generation(json.generation.id);
    expect(row.params).toMatchObject({ edit: { keepRest: true, action: "remove" } });
    await t.settle();
    const task = lastImageTask(t);
    expect(task.prompt).toMatch(/Remove the object under the red marking/);
    expect(task.references).toHaveLength(2);
    expect(task).not.toHaveProperty("mask");
    expect((await t.variants(json.generation.id))[0]!.status).toBe("ready");
  });

  it("пометка: инструкция на удаление объясняет картинки", async () => {
    const t = await setup();
    const source = await t.readySource();
    const response = await t.post(await t.body(source.id, { action: "remove", prompt: "", modelId: "nano-banana-2.1", quality: undefined }));
    expect(response.status).toBe(201);
    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(2);
    expect(task.prompt).toMatch(/Image 2/);
    expect(task.prompt).toMatch(/remove/i);
  });
});

describe("POST /api/edits: отказы", () => {
  it("цена другая — 409 price_changed с новой ценой, ничего не списано", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await t.body(source.id);
    const response = await t.post({ ...payload, expectedPrice: payload.expectedPrice + 1 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "price_changed", price: payload.expectedPrice });
    expect(await t.balance()).toBe(before);
  });

  it("«Убрать» с пустой маской — 422 «Сотрите ластиком», ничего не списано", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const response = await t.post(await t.body(source.id, { action: "remove", prompt: "", mask: await maskDataUri(SIDE, SIDE, undefined, true) }));
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/Сотрите ластиком/);
    expect(await t.balance()).toBe(before);
  });

  it("пустой запрос — 422", async () => {
    const t = await setup();
    const source = await t.readySource();
    expect((await t.post(await t.body(source.id, { prompt: "  " }))).status).toBe(422);
  });

  it("чужая или несуществующая картинка — 404", async () => {
    const t = await setup();
    expect((await t.post(await t.body(crypto.randomUUID()))).status).toBe(404);
  });

  it("повтор с тем же clientId — та же работа, без второго списания", async () => {
    const t = await setup();
    const source = await t.readySource();
    const payload = await t.body(source.id);
    const first = await (await t.post(payload)).json();
    const afterFirst = await t.balance();
    const again = await t.post(payload);
    expect(again.status).toBe(200);
    expect((await again.json()).generation.id).toBe(first.generation.id);
    expect(await t.balance()).toBe(afterFirst);
  });

  it("работа записалась, а ответ на COMMIT потерялся — файл маски записанной работы остаётся", async () => {
    const t = await setup();
    const source = await t.readySource();
    const lost = lostCommitDb(t.db);
    const { app } = createTestApp(lost.db, { clock: t.deps.clock, config: t.config });
    const payload = await t.body(source.id);
    lost.loseNext();
    expect((await app.request("/api/edits", jsonRequest(t.session.headers, payload))).status).toBe(500);
    const [written] = await t.db.select().from(generations).where(eq(generations.clientId, payload.clientId));
    const params = written!.params as { edit?: { maskKey: string } };
    expect(await readFile(t.config, params.edit!.maskKey)).not.toBeNull();
  });

  it("сбой модели — возврат кредитов, как у обычной генерации", async () => {
    const t = await setup();
    const source = await t.readySource();
    const payload = await t.body(source.id, { prompt: "шляпа [fake:content_rejected]" });
    const json = await (await t.post(payload)).json();
    await t.settle();
    expect((await t.generation(json.generation.id)).status).toBe("failed");
    expect((await t.refunds(json.generation.id)).reduce((sum, r) => sum + r.amount, 0)).toBe(payload.expectedPrice);
  });
});

describe("POST /api/edits: у правки кистью нет «Повторить»", () => {
  it("карточка правки помечена brushEdit — в ответе запуска, в ленте и в подробностях, и после сбоя; у обычной генерации метки нет", async () => {
    const t = await setup();
    const source = await t.readySource();
    const json = await (await t.post(await t.body(source.id))).json();
    expect(feedItemSchema.parse(json.results[0])).toMatchObject({ brushEdit: true });
    await t.settle();
    const failed = await (await t.post(await t.body(source.id, { prompt: "шляпа [fake:content_rejected]" }))).json();
    await t.settle();

    const feed = await (await t.app.request("/api/feed", { headers: t.session.headers })).json();
    const cards = feedPageSchema.parse(feed).items;
    expect(cards.find((card) => card.generationId === json.generation.id)).toMatchObject({ status: "ready", brushEdit: true });
    expect(cards.find((card) => card.generationId === failed.generation.id)).toMatchObject({ status: "failed", brushEdit: true });
    expect(cards.find((card) => card.id === source.id)).not.toHaveProperty("brushEdit");

    const details = await (await t.app.request(`/api/generations/${json.generation.id}`, { headers: t.session.headers })).json();
    expect(feedItemSchema.parse(details.results[0])).toMatchObject({ brushEdit: true });
  });
});

describe("POST /api/edits: пометки (specs/022-brush-notes)", () => {
  const box = { id: "b", kind: "rect", from: { x: 0.1, y: 0.1 }, to: { x: 0.3, y: 0.3 }, color: "yellow", width: 0.02 };
  const arrow = { id: "a", kind: "arrow", from: { x: 0.6, y: 0.8 }, to: { x: 0.8, y: 0.6 }, color: "blue", width: 0.02 };
  const label = { id: "c", kind: "text", at: { x: 0.5, y: 0.1 }, text: "сюда\tшляпу 😀", color: "red", size: 0.08 };

  /** Тело правки с пометками: цена — той же функцией, что на экране, с пометками, какими их нарисует сервер. */
  async function notedBody(t: Awaited<ReturnType<typeof setup>>, sourceId: string, annotations: unknown[], patch: Record<string, unknown> = {}) {
    const draft = await t.body(sourceId, { mask: await maskDataUri(SIDE, SIDE, undefined, true), ...patch, expectedPrice: 0 });
    const notes = drawableAnnotations(annotations as Annotation[], { width: SIDE, height: SIDE });
    const price = editPriceOf({ ...draft, notes, references: 0, source: { width: SIDE, height: SIDE } } as Parameters<typeof editPriceOf>[0], DEFAULT_PRICE_MARKUP, PRICE_TABLE)!;
    return { ...draft, annotations, expectedPrice: price };
  }

  it("только рамка: закрашивать не нужно — область из рамки, пометки в работе, модель видит их на копии и в запросе", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await notedBody(t, source.id, [box, label]);
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.balance).toBe(before - payload.expectedPrice);
    const row = await t.generation(json.generation.id);
    const edit = (row.params as { edit: { maskKey: string; notes?: { kind: string; text?: string }[] } }).edit;
    expect(edit.notes?.map((n) => n.kind)).toEqual(["rect", "text"]);
    // Сервер хранит подпись такой, какой её нарисует: без эмодзи, табуляция — пробел.
    expect(edit.notes?.[1]?.text).toBe("сюда шляпу ");
    // Маска — с рамкой: копия, не знающая пометок, отправит работу по ней.
    const mask = await sharp((await readFile(t.config, edit.maskKey))!.data).greyscale().raw().toBuffer();
    expect(mask[Math.round(0.2 * SIDE) * SIDE + Math.round(0.2 * SIDE)]).toBe(255);
    expect(mask[Math.round(0.8 * SIDE) * SIDE + Math.round(0.8 * SIDE)]).toBe(0);

    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(2);
    expect(task.prompt).toMatch(/arrow/i);
    expect(task.prompt).toContain('"сюда шляпу"');
    expect(task.prompt).toContain("добавь красную шляпу");
    // Копия — с жёлтой рамкой на краю, оригинал — без.
    const edgeOf = async (uri: string) => {
      const { data, info } = await sharp(Buffer.from(uri.split(",")[1]!, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const i = (Math.round(0.2 * info.height) * info.width + Math.round(0.1 * info.width)) * 3;
      return [data[i]!, data[i + 1]!, data[i + 2]!];
    };
    const [plain, marked] = await Promise.all([edgeOf(task.references[0]!.dataUri!), edgeOf(task.references[1]!.dataUri!)]);
    expect(marked[0]! > 200 && marked[1]! > 160 && marked[2]! < 90, `рамка ${marked}`).toBe(true);
    expect(plain).not.toEqual(marked);
    expect((await t.variants(json.generation.id))[0]!.status).toBe("ready");
  });

  it("только стрелка: правка всей картинки — маска во всю картинку", async () => {
    const t = await setup();
    const source = await t.readySource();
    const response = await t.post(await notedBody(t, source.id, [arrow]));
    expect(response.status).toBe(201);
    const row = await t.generation((await response.json()).generation.id);
    const mask = await sharp((await readFile(t.config, (row.params as { edit: { maskKey: string } }).edit.maskKey))!.data).greyscale().raw().toBuffer();
    expect(mask.every((v) => v === 255)).toBe(true);
  });

  it("«Убрать» пометки не берёт: в работе их нет, запрос — обычное удаление", async () => {
    const t = await setup();
    const source = await t.readySource();
    const payload = await t.body(source.id, { action: "remove", prompt: "" });
    const response = await t.post({ ...payload, annotations: [arrow] });
    expect(response.status).toBe(201);
    const row = await t.generation((await response.json()).generation.id);
    expect(row.params).not.toHaveProperty("edit.notes");
    await t.settle();
    expect(lastImageTask(t).prompt).not.toMatch(/arrow/i);
  });

  it("пустая маска и пометки из пустых подписей — правка всей картинки по тексту; цена без пометок — 409", async () => {
    const t = await setup();
    const source = await t.readySource();
    const blank = await notedBody(t, source.id, [{ ...label, text: "😀" }], { whole: true });
    const empty = await t.post(blank);
    expect(empty.status).toBe(201);
    const row = await t.generation((await empty.json()).generation.id);
    expect(row.params).toMatchObject({ edit: { whole: true } });
    // Длинные подписи удлиняют запрос модели: цена без них расходится с ценой сервера — 409, а не тихое списание.
    const long = { ...label, text: "очень длинная подпись про шляпу ".repeat(6).trim() };
    const priced = await notedBody(t, source.id, [long, { ...long, id: "d" }, { ...long, id: "e" }], { mask: await maskDataUri() });
    const plain = await t.body(source.id);
    if (priced.expectedPrice !== plain.expectedPrice) {
      const response = await t.post({ ...priced, expectedPrice: plain.expectedPrice });
      expect(response.status).toBe(409);
    }
    expect((await t.post(priced)).status).toBe(201);
  });

  it("повтор с тем же clientId и пометками — та же работа, без второго списания", async () => {
    const t = await setup();
    const source = await t.readySource();
    const payload = await notedBody(t, source.id, [box]);
    const first = await (await t.post(payload)).json();
    const afterFirst = await t.balance();
    const again = await t.post(payload);
    expect(again.status).toBe(200);
    expect((await again.json()).generation.id).toBe(first.generation.id);
    expect(await t.balance()).toBe(afterFirst);
  });

  it("без текста и «Только картинка с пометками»: одна копия с пометками, просьба сделать показанное, подпись в ленте, списана показанная цена", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await notedBody(t, source.id, [arrow, label], { prompt: "", notesOnly: true, mask: await maskDataUri() });
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.balance).toBe(before - payload.expectedPrice);
    expect(feedItemSchema.parse(json.results[0]).prompt).toBe(NOTES_LABEL);
    const row = await t.generation(json.generation.id);
    expect(row.prompt).toBe(NOTES_LABEL);
    expect(row.params).toMatchObject({ edit: { byNotes: true, notesOnly: true, keepRest: true } });

    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(1);
    expect(task.prompt).not.toMatch(/Image 2/);
    expect(task.prompt).toContain('"сюда шляпу"');
    expect(task.prompt.split("\nEdit: ")[1]).toMatch(/marks/i);
    expect(task.prompt).not.toContain(NOTES_LABEL);
    // Копия с пометками: синяя стрелка на ней.
    const { data, info } = await sharp(Buffer.from(task.references[0]!.dataUri!.split(",")[1]!, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const i = (Math.round(0.7 * info.height) * info.width + Math.round(0.7 * info.width)) * 3;
    expect(data[i + 2]! > 200 && data[i + 2]! > data[i]! + 60, `стрелка ${[data[i], data[i + 1], data[i + 2]]}`).toBe(true);
    // «Сохранить остальное» — склейка с оригиналом, как прежде.
    expect((await t.variants(json.generation.id))[0]!.status).toBe("ready");
  });

  it("цена до запуска с галочкой и без — каждая своя; чужая — 409, ничего не списано", async () => {
    const t = await setup();
    const source = await t.readySource();
    const one = await notedBody(t, source.id, [arrow], { notesOnly: true });
    const two = await notedBody(t, source.id, [arrow]);
    if (one.expectedPrice !== two.expectedPrice) {
      const before = await t.balance();
      expect((await t.post({ ...one, expectedPrice: two.expectedPrice })).status).toBe(409);
      expect(await t.balance()).toBe(before);
    }
    expect((await t.post(one)).status).toBe(201);
    expect((await t.post(two)).status).toBe(201);
  });

  it("галочка с референсами: копия с пометками первой, референсы со второй картинки", async () => {
    const t = await setup();
    const source = await t.readySource();
    const refId = await t.uploadReference();
    const payload = await notedBody(t, source.id, [box], { notesOnly: true, referenceIds: [refId] });
    const price = editPriceOf(
      { ...payload, references: 1, notes: drawableAnnotations([box] as Annotation[], { width: SIDE, height: SIDE }), source: { width: SIDE, height: SIDE } } as Parameters<typeof editPriceOf>[0],
      DEFAULT_PRICE_MARKUP,
      PRICE_TABLE,
    )!;
    const response = await t.post({ ...payload, expectedPrice: price });
    expect(response.status).toBe(201);
    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(2);
    expect(task.prompt).toMatch(/Image 2 is a reference sample/);
  });

  it("пустой текст без пометок (или из пустых подписей) — 422 «Напишите, что сделать»", async () => {
    const t = await setup();
    const source = await t.readySource();
    const plain = await t.post(await t.body(source.id, { prompt: "" }));
    expect(plain.status).toBe(422);
    const blank = await t.post(await notedBody(t, source.id, [{ ...label, text: "😀" }], { prompt: "", mask: await maskDataUri() }));
    expect(blank.status).toBe(422);
    expect(JSON.stringify(await blank.json())).toMatch(/Напишите, что сделать/);
  });

  it("отправка заново берёт настройки из работы: работа без новых полей уходит как раньше — две картинки и текст человека", async () => {
    const t = await setup();
    const source = await t.readySource();
    const response = await t.post(await notedBody(t, source.id, [arrow], { notesOnly: true }));
    const id = (await response.json()).generation.id as string;
    // Так работу записала бы старая копия сервера: без notesOnly и byNotes.
    const row = await t.generation(id);
    const { notesOnly: _n, byNotes: _b, ...edit } = (row.params as { edit: Record<string, unknown> }).edit;
    await t.db.update(generations).set({ params: { ...row.params, edit } as typeof row.params }).where(eq(generations.id, id));
    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(2);
    expect(task.prompt.endsWith("Edit: добавь красную шляпу")).toBe(true);
  });
});

describe("POST /api/edits: без выделения — вся картинка по тексту", () => {
  const empty = () => maskDataUri(SIDE, SIDE, undefined, true);

  it("GPT: одна картинка — оригинал, запрос про всю картинку; списана показанная цена; без склейки, даже если галочка пришла", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await t.body(source.id, { mask: await empty(), whole: true, count: 2 });
    const masked = await t.body(source.id, { count: 2 });
    expect(payload.expectedPrice).toBeGreaterThan(0);
    expect(payload.expectedPrice).not.toBe(masked.expectedPrice);
    const response = await t.post(payload);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.balance).toBe(before - payload.expectedPrice);
    expect(feedItemSchema.parse(json.results[0])).toMatchObject({ prompt: "добавь красную шляпу" });
    const row = await t.generation(json.generation.id);
    expect(row.params).toMatchObject({ edit: { whole: true, keepRest: false } });

    await t.settle();
    const task = lastImageTask(t);
    expect(task.references).toHaveLength(1);
    expect(task.prompt).not.toMatch(/red overlay|Image 2/);
    expect(task.prompt.endsWith("Edit: добавь красную шляпу")).toBe(true);
    // Склейки нет: второй вариант подделки отличается от оригинала и у края.
    const [, second] = (await t.variants(json.generation.id)).sort((a, b) => a.variantIndex - b.variantIndex);
    const original = await pixels(t.config, source.originalKey!);
    const out = await pixels(t.config, second!.originalKey!);
    let changed = 0;
    for (let i = 0; i < 10 * SIDE; i++) if (out.data[i * 4] !== original.data[i * 4]) changed++;
    expect(changed).toBeGreaterThan(0);
  });

  it("цена с копией с пометкой вместо цены без выделения — 409, ничего не списано", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await t.body(source.id, { mask: await empty(), whole: true });
    const masked = await t.body(source.id);
    const response = await t.post({ ...payload, expectedPrice: masked.expectedPrice });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ price: payload.expectedPrice });
    expect(await t.balance()).toBe(before);
  });

  it("без текста — 422 «Напишите, что сделать»", async () => {
    const t = await setup();
    const source = await t.readySource();
    const response = await t.post(await t.body(source.id, { mask: await empty(), whole: true, prompt: "" }));
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/Напишите, что сделать/);
  });
});

describe("POST /api/edits: конкурентная смена наценки", () => {
  it("Audit8 F7: конкурентная смена наценки при launchEdit возвращает 409 price_changed с пересчитанной новой ценой", async () => {
    const t = await setup();
    const source = await t.readySource();
    const before = await t.balance();
    const payload = await t.body(source.id);
    const newMarkup = DEFAULT_PRICE_MARKUP + 1;
    const expectedNewPrice = editPriceOf(
      { ...payload, references: 0, source: { width: SIDE, height: SIDE } } as Parameters<typeof editPriceOf>[0],
      newMarkup,
      PRICE_TABLE,
    );
    expect(expectedNewPrice).toBeGreaterThan(payload.expectedPrice);

    let lockAcquired!: () => void;
    const locked = new Promise<void>((resolve) => (lockAcquired = resolve));
    let releaseLock!: () => void;
    const hold = new Promise<void>((resolve) => (releaseLock = resolve));

    const holder = withTransaction(t.db, async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, t.session.user.id)).for("update");
      lockAcquired();
      await hold;
      await tx.update(users).set({ priceMarkup: newMarkup }).where(eq(users.id, t.session.user.id));
    });

    await locked;
    const responsePromise = t.post(payload);
    await new Promise((r) => setTimeout(r, 80));
    releaseLock();
    await holder;

    const response = await responsePromise;
    expect(response.status).toBe(409);
    const json = await response.json();
    expect(json).toMatchObject({ error: "price_changed", price: expectedNewPrice });
    expect(await t.balance()).toBe(before);
  });
});
