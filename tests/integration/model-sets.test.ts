import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { newId, newProviderTaskId } from "@server/db/ids";
import { catalogModelMarks, generations, userModelSets } from "@server/db/schema";
import type { AdminModelsDto, AdminModelsKind } from "@shared/api/model-sets";
import type { ModelSet, ModelSetsDto } from "@shared/model-sets";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// «Мои модели» (specs/013-my-models): личный набор приходит в стартовом ответе, меняется операциями, новичок получает
// стартовый набор, бывалый — свои модели; новинки админа сами попадают в наборы на 14 дней, но не к тем, кто их убирал.

const testDb = useTestDatabase();
const DAY = 24 * 3_600_000;
const clock = createManualClock(new Date("2026-11-16T10:00:00Z"));
let world: ReturnType<typeof createTestApp>;

beforeAll(() => {
  world = createTestApp(testDb.current.db, { clock });
});

type Session = Awaited<ReturnType<typeof loginAs>>;

async function bootstrap(session: Session): Promise<ModelSetsDto> {
  const response = await world.app.request("/api/bootstrap", { headers: session.headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { modelSets: ModelSetsDto }).modelSets;
}

async function patch(session: Session, kind: string, body: unknown) {
  return world.app.request(`/api/model-sets/${kind}`, {
    method: "PATCH",
    headers: { ...session.headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function patchOk(session: Session, kind: string, body: unknown): Promise<ModelSet> {
  const response = await patch(session, kind, body);
  expect(response.status).toBe(200);
  return (await response.json()) as ModelSet;
}

async function admin(path: string, method: "GET" | "PUT", session: Session, body?: unknown) {
  return world.app.request(`/api/admin/models${path}`, {
    method,
    headers: { ...session.headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function adminOk(path: string, session: Session, body: unknown): Promise<AdminModelsKind> {
  const response = await admin(path, "PUT", session, body);
  expect(response.status).toBe(200);
  return (await response.json()) as AdminModelsKind;
}

/** Генерации человека: по ним считается частота. */
async function generate(userId: string, modelId: string, times: number, extra: { kind?: "image" | "video" } = {}) {
  for (let i = 0; i < times; i++) {
    await testDb.current.db.insert(generations).values({
      id: newId(),
      providerTaskId: newProviderTaskId(),
      userId,
      clientId: newId(),
      prompt: "кот",
      modelId,
      kind: extra.kind ?? "image",
      params: { resolution: "1K", aspect: "1:1", width: 1024, height: 1024 },
      count: 1,
      pricePerImage: 1,
      priceTotal: 1,
      priceVersion: "test",
      deadlineAt: new Date(Date.now() + 60_000),
    });
  }
}

const DEFAULT_IMAGE_STARTER = ["gpt-image-2.5-sunburst", "nano-banana-2.1", "nano-banana-pro", "seedream-5.5"];
const DEFAULT_VIDEO_STARTER = ["kling-4.0", "seedance-2.5"];

describe("стартовый ответ", () => {
  it("новичок получает стартовые наборы по умолчанию, режим «по частоте», пустую частоту", async () => {
    const sets = await bootstrap(await loginAs(testDb.current.db));
    expect(sets.image).toEqual({ models: DEFAULT_IMAGE_STARTER, orderMode: "usage", removed: [] });
    expect(sets.video).toEqual({ models: DEFAULT_VIDEO_STARTER, orderMode: "usage", removed: [] });
    expect(sets.usage).toEqual({ image: {}, video: {} });
    expect(sets.novelties).toEqual([]);
  });

  it("бывалый: свои модели по частоте, затем стартовый набор без повторов; чужая вкладка не считается", async () => {
    const session = await loginAs(testDb.current.db);
    await generate(session.user.id, "flux-3-image", 1);
    await generate(session.user.id, "nano-banana-pro", 3);
    await generate(session.user.id, "seedance-2.5", 2, { kind: "video" });
    const sets = await bootstrap(session);
    expect(sets.image.models).toEqual(["nano-banana-pro", "flux-3-image", "gpt-image-2.5-sunburst", "nano-banana-2.1", "seedream-5.5"]);
    expect(sets.video.models).toEqual(["seedance-2.5", "kling-4.0"]);
    expect(sets.usage).toEqual({ image: { "nano-banana-pro": 3, "flux-3-image": 1 }, video: { "seedance-2.5": 2 } });
  });

  it("частота — по последним 100 своим генерациям вкладки", async () => {
    const session = await loginAs(testDb.current.db);
    await generate(session.user.id, "flux-3-image", 30);
    await generate(session.user.id, "nano-banana-pro", 100);
    expect((await bootstrap(session)).usage.image).toEqual({ "nano-banana-pro": 100 });
  });

  it("набор запоминается при первом входе: повторный стартовый ответ его не меняет и не дублирует", async () => {
    const session = await loginAs(testDb.current.db);
    const first = await bootstrap(session);
    await generate(session.user.id, "flux-3-image", 2);
    const second = await bootstrap(session);
    expect(second.image.models).toEqual(first.image.models);
    expect(second.usage.image).toEqual({ "flux-3-image": 2 });
    const rows = await testDb.current.db.select().from(userModelSets).where(eq(userModelSets.userId, session.user.id));
    expect(rows).toHaveLength(2);
  });

  it("модели, которых больше нет в каталоге, не показываются", async () => {
    const session = await loginAs(testDb.current.db);
    await bootstrap(session);
    await testDb.current.db
      .update(userModelSets)
      .set({ models: ["gone-model", "nano-banana-pro"], removed: ["gone-2"] })
      .where(and(eq(userModelSets.userId, session.user.id), eq(userModelSets.kind, "image")));
    expect((await bootstrap(session)).image).toEqual({ models: ["nano-banana-pro"], orderMode: "usage", removed: [] });
  });
});

describe("PATCH /api/model-sets/:kind", () => {
  it("добавить, убрать, переставить, сменить режим — и стартовый ответ показывает то же", async () => {
    const session = await loginAs(testDb.current.db);
    await bootstrap(session);
    expect((await patchOk(session, "image", { op: "add", modelId: "flux-3-image" })).models).toEqual([...DEFAULT_IMAGE_STARTER, "flux-3-image"]);
    expect(await patchOk(session, "image", { op: "remove", modelId: "nano-banana-2.1" })).toEqual({
      models: ["gpt-image-2.5-sunburst", "nano-banana-pro", "seedream-5.5", "flux-3-image"],
      orderMode: "usage",
      removed: ["nano-banana-2.1"],
    });
    const ordered = await patchOk(session, "image", { op: "order", models: ["flux-3-image", "seedream-5.5", "gpt-image-2.5-sunburst", "nano-banana-pro"] });
    expect(ordered).toEqual({
      models: ["flux-3-image", "seedream-5.5", "gpt-image-2.5-sunburst", "nano-banana-pro"],
      orderMode: "manual",
      removed: ["nano-banana-2.1"],
    });
    expect((await patchOk(session, "image", { op: "mode", mode: "usage" })).orderMode).toBe("usage");
    const sets = await bootstrap(session);
    expect(sets.image).toEqual({ ...ordered, orderMode: "usage" });
    // Вкладка видео не тронута.
    expect(sets.video.models).toEqual(DEFAULT_VIDEO_STARTER);
  });

  it("операция до первого стартового ответа сама создаёт набор", async () => {
    const session = await loginAs(testDb.current.db);
    expect((await patchOk(session, "video", { op: "remove", modelId: "seedance-2.5" })).models).toEqual(["kling-4.0"]);
  });

  it("модель не из каталога вкладки → 422, чужая вкладка → 404, без входа → 401", async () => {
    const session = await loginAs(testDb.current.db);
    const wrong = await patch(session, "image", { op: "add", modelId: "kling-4.0" });
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as { message: string }).message).toBe("Такой модели нет");
    expect((await patch(session, "audio", { op: "add", modelId: "x" })).status).toBe(404);
    expect((await patch(session, "image", { op: "jump" })).status).toBe(422);
    const anonymous = await world.app.request("/api/model-sets/image", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", modelId: "flux-3-image" }),
    });
    expect(anonymous.status).toBe(401);
  });

  it("одновременные операции двух устройств не затирают друг друга", async () => {
    const session = await loginAs(testDb.current.db);
    await bootstrap(session);
    await Promise.all([
      patchOk(session, "image", { op: "add", modelId: "flux-3-image" }),
      patchOk(session, "image", { op: "add", modelId: "krea-3" }),
      patchOk(session, "image", { op: "remove", modelId: "seedream-5.5" }),
    ]);
    const sets = await bootstrap(session);
    expect(sets.image.models).toEqual(expect.arrayContaining(["flux-3-image", "krea-3"]));
    expect(sets.image.models).not.toContain("seedream-5.5");
  });
});

describe("админ: стартовый набор и новинки", () => {
  it("не админу — 403", async () => {
    const session = await loginAs(testDb.current.db);
    expect((await admin("", "GET", session)).status).toBe(403);
    expect((await admin("/image/starter", "PUT", session, { models: [] })).status).toBe(403);
    expect((await admin("/image/novelty", "PUT", session, { modelId: "flux-3-image", on: true })).status).toBe(403);
  });

  it("стартовый набор: админ задаёт состав и порядок, новичок получает его, у вошедших раньше ничего не меняется", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const earlier = await loginAs(testDb.current.db);
    const before = await bootstrap(earlier);
    const initial = (await (await admin("", "GET", boss)).json()) as AdminModelsDto;
    expect(initial.image.starter).toEqual(DEFAULT_IMAGE_STARTER);
    expect(initial.video).toEqual({ starter: DEFAULT_VIDEO_STARTER, novelties: [], revision: expect.any(Number) });

    expect((await adminOk("/image/starter", boss, { models: ["seedream-5.5", "flux-3-image"] })).starter).toEqual(["seedream-5.5", "flux-3-image"]);
    expect((await admin("/image/starter", "PUT", boss, { models: ["kling-4.0"] })).status).toBe(422);
    expect((await bootstrap(await loginAs(testDb.current.db))).image.models).toEqual(["seedream-5.5", "flux-3-image"]);
    expect((await bootstrap(earlier)).image).toEqual(before.image);

    await adminOk("/image/starter", boss, { models: DEFAULT_IMAGE_STARTER });
  });

  it("два одновременных сохранения набора не дают смеси списков: остаётся один из них целиком", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const first = ["flux-3-image"];
    const second = ["krea-3", "seedream-5.5"];
    for (let round = 0; round < 5; round++) {
      await adminOk("/image/starter", boss, { models: [] });
      await Promise.all([adminOk("/image/starter", boss, { models: first }), adminOk("/image/starter", boss, { models: second })]);
      const { starter } = ((await (await admin("", "GET", boss)).json()) as AdminModelsDto).image;
      expect([first, second]).toContainEqual(starter);
    }
    await adminOk("/image/starter", boss, { models: DEFAULT_IMAGE_STARTER });
  });

  it("новинка: наверх всем, кто её не убирал; метка 14 дней; потом остаётся в наборе", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const keeper = await loginAs(testDb.current.db);
    const refuser = await loginAs(testDb.current.db);
    await bootstrap(keeper);
    await bootstrap(refuser);
    await patchOk(refuser, "image", { op: "add", modelId: "krea-3" });
    await patchOk(refuser, "image", { op: "remove", modelId: "krea-3" });

    const marked = await adminOk("/image/novelty", boss, { modelId: "krea-3", on: true });
    expect(marked.novelties).toEqual([
      { modelId: "krea-3", markedAt: clock.now().toISOString(), until: new Date(clock.ms() + 14 * DAY).toISOString() },
    ]);
    // Повторная отметка дату не сдвигает.
    clock.advance(DAY);
    expect((await adminOk("/image/novelty", boss, { modelId: "krea-3", on: true })).novelties[0]!.markedAt).toBe(marked.novelties[0]!.markedAt);

    const keeperSets = await bootstrap(keeper);
    expect(keeperSets.image.models[0]).toBe("krea-3");
    expect(keeperSets.novelties).toEqual([{ kind: "image", modelId: "krea-3", until: marked.novelties[0]!.until }]);
    // Повторный заход не дублирует.
    expect((await bootstrap(keeper)).image.models.filter((id) => id === "krea-3")).toHaveLength(1);

    const refuserSets = await bootstrap(refuser);
    expect(refuserSets.image.models).not.toContain("krea-3");
    expect(refuserSets.novelties).toHaveLength(1);

    const novice = await bootstrap(await loginAs(testDb.current.db));
    expect(novice.image.models).toEqual(["krea-3", ...DEFAULT_IMAGE_STARTER]);

    clock.advance(13 * DAY);
    const after = await bootstrap(keeper);
    expect(after.novelties).toEqual([]);
    expect(after.image.models).toContain("krea-3");
    expect(((await (await admin("", "GET", boss)).json()) as AdminModelsDto).image.novelties).toHaveLength(1);
  });

  it("снятая отметка гасит метку сразу, модель остаётся в наборах; новичкам больше не добавляется", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const person = await loginAs(testDb.current.db);
    await bootstrap(person);
    await adminOk("/video/novelty", boss, { modelId: "veo-3.1-fast", on: true });
    expect((await bootstrap(person)).video.models[0]).toBe("veo-3.1-fast");
    expect((await adminOk("/video/novelty", boss, { modelId: "veo-3.1-fast", on: false })).novelties).toEqual([]);
    const sets = await bootstrap(person);
    expect(sets.novelties.filter((novelty) => novelty.kind === "video")).toEqual([]);
    expect(sets.video.models).toContain("veo-3.1-fast");
    expect((await bootstrap(await loginAs(testDb.current.db))).video.models).toEqual(DEFAULT_VIDEO_STARTER);
    const marks = await testDb.current.db.select().from(catalogModelMarks).where(eq(catalogModelMarks.modelId, "veo-3.1-fast"));
    expect(marks[0]?.noveltyAt).toBeNull();
  });

  it("запись по устаревшей версии — 409 и ничего не меняет: запрос, брошенный браузером, дошёл после нового", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const shown = ((await (await admin("", "GET", boss)).json()) as AdminModelsDto).image;
    const base = shown.revision;
    // Опоздавшая отметка переключает новинку туда, где её нет: если бы она прошла, это было бы видно.
    const lateOn = !shown.novelties.some((novelty) => novelty.modelId === "krea-3");
    const saved = await adminOk("/image/starter", boss, { models: ["flux-3-image"], revision: base });
    expect(saved.revision).not.toBeNull();
    expect(saved.revision!).toBeGreaterThan(base ?? 0);

    const late = await admin("/image/starter", "PUT", boss, { models: ["seedream-5.5"], revision: base });
    expect(late.status).toBe(409);
    const lateNovelty = await admin("/image/novelty", "PUT", boss, { modelId: "krea-3", on: lateOn, revision: base });
    expect(lateNovelty.status).toBe(409);
    const state = ((await (await admin("", "GET", boss)).json()) as AdminModelsDto).image;
    expect(state).toEqual({ starter: ["flux-3-image"], novelties: shown.novelties, revision: saved.revision });

    // Новинка тоже двигает версию: следующая запись идёт от версии её ответа.
    const marked = await adminOk("/image/novelty", boss, { modelId: "krea-3", on: true, revision: saved.revision });
    expect(marked.revision!).toBeGreaterThan(saved.revision!);
    expect((await admin("/image/starter", "PUT", boss, { models: [], revision: saved.revision })).status).toBe(409);
    const unmarked = await adminOk("/image/novelty", boss, { modelId: "krea-3", on: false, revision: marked.revision });
    // Версия у вкладки своя; запись без версии (прежний клиент) — без проверки.
    const video = ((await (await admin("", "GET", boss)).json()) as AdminModelsDto).video.revision;
    expect((await admin("/video/starter", "PUT", boss, { models: DEFAULT_VIDEO_STARTER, revision: video })).status).toBe(200);
    await adminOk("/image/starter", boss, { models: DEFAULT_IMAGE_STARTER, revision: unmarked.revision });
    await adminOk("/image/starter", boss, { models: DEFAULT_IMAGE_STARTER });
  });

  it("новинка не из каталога вкладки → 422", async () => {
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    expect((await admin("/image/novelty", "PUT", boss, { modelId: "kling-4.0", on: true })).status).toBe(422);
  });

  it("админ без keySetId получает полный каталог картинок и видео в GET /api/admin/models", async () => {
    const bossWithoutKeySet = await loginAs(testDb.current.db, { role: "admin", keySetId: null });
    const bootRes = await world.app.request("/api/bootstrap", { headers: bossWithoutKeySet.headers });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as { catalog: { models: unknown[]; video: { models: unknown[] } } };
    expect(boot.catalog.models).toEqual([]);
    expect(boot.catalog.video.models).toEqual([]);

    const res = await admin("", "GET", bossWithoutKeySet);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AdminModelsDto & {
      catalog?: {
        markup: number;
        models: { id: string }[];
        priceTable: { models: Record<string, unknown> };
        video: { models: { id: string }[] };
      };
    };
    expect(body.catalog).toBeDefined();
    expect(body.catalog!.markup).toBe(1);
    expect(body.catalog!.models.map((m) => m.id)).toContain("gpt-image-2.5-sunburst");
    expect(body.catalog!.priceTable.models["gpt-image-2.5-sunburst"]).toBeDefined();
    expect(body.catalog!.video.models.map((m) => m.id)).toContain("kling-4.0");
  });
});
