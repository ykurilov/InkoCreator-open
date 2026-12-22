import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { characterSheets, references, results, users } from "@server/db/schema";
import { createCharacterSheetResponseSchema } from "@shared/api/character-sheets";
import { feedPageSchema } from "@shared/api/feed";
import { referenceSchema, uploadedReferencesPageSchema } from "@shared/api/references";
import { apiErrorSchema } from "@shared/api/common";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// POST /api/character-sheets: клиент сам собирает карту персонажа из своих фото. Карта бесплатная, лица ищутся до сохранения:
// не нашлось — отказ no_face и ничего не записано.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;

async function upload(session: Session, png: Buffer) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(png)], "photo.png", { type: "image/png" }));
  const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  expect([200, 201]).toContain(response.status);
  return referenceSchema.parse(await response.json()).id;
}

const plain = (color: string, width = 900, height = 1200) => sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

// Настоящее лицо — фото астронавта NASA (общественное достояние) на цветном фоне; цвет фона отличает файлы друг от друга.
const withFace = (color: string) =>
  sharp({ create: { width: 1200, height: 1600, channels: 3, background: color } })
    .composite([{ input: readFileSync("tests/fixtures/images/astronaut.webp"), left: 344, top: 500 }])
    .png()
    .toBuffer();

async function facePhotos(session: Session, count: number) {
  const ids: string[] = [];
  for (const color of ["#8aa0b0", "#a08a8a", "#8aa08a", "#a0a08a"].slice(0, count)) ids.push(await upload(session, await withFace(color)));
  return ids;
}

const create = (session: Session, body: unknown) =>
  app.request("/api/character-sheets", {
    method: "POST",
    headers: { ...session.headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("POST /api/character-sheets", () => {
  it("собирает карту из своих фото: референс с пометкой карты, работа в ленте, кредиты не списаны", async () => {
    const me = await loginAs(testDb.current.db, { balance: 500 });
    const faces = await facePhotos(me, 4);
    const body = await upload(me, await withFace("#7090a0"));
    const response = await create(me, { faceReferenceIds: faces, bodyReferenceId: body, name: "  Рио  " });
    expect(response.status).toBe(201);
    const sheet = createCharacterSheetResponseSchema.parse(await response.json());
    expect(sheet.reference).toMatchObject({ kind: "image", source: "result" });
    expect(sheet.reference.thumbUrl).toBeTruthy();
    expect(sheet.bodyFaceFound).toBe(true);

    const [row] = await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.referenceId, sheet.reference.id));
    expect(row).toMatchObject({ userId: me.user.id, name: "Рио" });
    const uploaded = uploadedReferencesPageSchema.parse(await (await app.request("/api/references", { headers: me.headers })).json());
    expect(uploaded.items.find((item) => item.id === sheet.reference.id)).toMatchObject({ characterSheet: true });
    const feed = feedPageSchema.parse(await (await app.request("/api/feed", { headers: me.headers })).json());
    expect(feed.items.map((item) => item.id)).toContain(sheet.resultId);
    const [user] = await testDb.current.db.select().from(users).where(eq(users.id, me.user.id));
    expect(user!.balance).toBe(500);
  });

  it("одно фото — и лицо, и в рост: карта собирается", async () => {
    const me = await loginAs(testDb.current.db);
    const [photo] = await facePhotos(me, 1);
    const response = await create(me, { faceReferenceIds: [photo], bodyReferenceId: photo, name: "Рио" });
    expect(response.status).toBe(201);
  });

  it("без входа — 401", async () => {
    const response = await app.request("/api/character-sheets", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);
  });

  it("лишнее, пустое и не похожее на id — 422 без сборки", async () => {
    const me = await loginAs(testDb.current.db);
    const [photo] = await facePhotos(me, 1);
    const ok = { faceReferenceIds: [photo], bodyReferenceId: photo, name: "Рио" };
    for (const bad of [
      { ...ok, faceReferenceIds: [] },
      { ...ok, faceReferenceIds: [photo, photo, photo, photo, photo] },
      { ...ok, name: "   " },
      { ...ok, name: "я".repeat(61) },
      { ...ok, bodyReferenceId: "не-id" },
    ]) {
      expect((await create(me, bad)).status).toBe(422);
    }
    expect(await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.userId, me.user.id))).toHaveLength(0);
  });

  it("чужое фото — как несуществующее: 404 с номером фото, ничего не создано", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const [mine, , third] = await facePhotos(me, 3);
    const [foreign] = await facePhotos(other, 1);
    const response = await create(me, { faceReferenceIds: [mine, third!, foreign], bodyReferenceId: mine, name: "Рио" });
    expect(response.status).toBe(404);
    const error = apiErrorSchema.parse(await response.json());
    expect(error).toMatchObject({ error: "not_found", message: "Фото 3 не найдено среди ваших картинок" });
    expect(await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.userId, me.user.id))).toHaveLength(0);
  });

  it("на фото нет лица — 422 no_face: какие фото, ничего не записано", async () => {
    const me = await loginAs(testDb.current.db);
    const [face1, face3] = await facePhotos(me, 2);
    const blank2 = await upload(me, await plain("#5b7fa6"));
    const blank4 = await upload(me, await plain("#6f9a6a"));
    const body = await upload(me, await withFace("#7090a0"));
    const response = await create(me, { faceReferenceIds: [face1!, blank2, face3!, blank4], bodyReferenceId: body, name: "Рио" });
    expect(response.status).toBe(422);
    const error = apiErrorSchema.parse(await response.json());
    expect(error).toMatchObject({ error: "no_face", message: "На фото 2 и фото 4 не найдено лицо. Выберите снимки, где лицо видно крупно", referenceIds: [blank2, blank4] });
    expect(await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.userId, me.user.id))).toHaveLength(0);
    expect(await testDb.current.db.select().from(results).where(eq(results.userId, me.user.id))).toHaveLength(0);
  });

  it("на фото в рост лица нет — карта собирается, bodyFaceFound: false", async () => {
    const me = await loginAs(testDb.current.db);
    const faces = await facePhotos(me, 2);
    const body = await upload(me, await plain("#1f3550", 1000, 1500));
    const response = await create(me, { faceReferenceIds: faces, bodyReferenceId: body, name: "Рио" });
    expect(response.status).toBe(201);
    expect(createCharacterSheetResponseSchema.parse(await response.json()).bodyFaceFound).toBe(false);
  });

  it("вторая сборка того же человека, пока идёт первая, — 429, первая доходит до конца", async () => {
    const me = await loginAs(testDb.current.db);
    const faces = await facePhotos(me, 4);
    const input = { faceReferenceIds: faces, bodyReferenceId: faces[0], name: "Рио" };
    const statuses = (await Promise.all([create(me, input), create(me, input)])).map((response) => response.status).sort();
    expect(statuses).toEqual([201, 429]);
    // Когда первая закончилась, следующая сборка идёт.
    expect((await create(me, input)).status).toBe(201);
  });

  it("идемпотентность по clientId: повтор возвращает ту же карту (200), другие параметры — 409, удалённая — 404 earlier_deleted", async () => {
    const me = await loginAs(testDb.current.db);
    const [photo1, photo2] = await facePhotos(me, 2);
    const clientId = crypto.randomUUID();
    const input = { faceReferenceIds: [photo1!], bodyReferenceId: photo1!, name: "Рио", clientId };

    const first = await create(me, input);
    expect(first.status).toBe(201);
    const firstSheet = createCharacterSheetResponseSchema.parse(await first.json());

    // Повтор с тем же clientId и теми же параметрами — 200 с той же картой, дубль не создаётся.
    const repeat = await create(me, input);
    expect(repeat.status).toBe(200);
    const repeatSheet = createCharacterSheetResponseSchema.parse(await repeat.json());
    expect(repeatSheet.resultId).toBe(firstSheet.resultId);
    expect(repeatSheet.reference.id).toBe(firstSheet.reference.id);
    expect(await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.userId, me.user.id))).toHaveLength(1);

    // Повтор с тем же clientId, но другим именем или фото — 409 idempotency_conflict.
    const diffName = await create(me, { ...input, name: "Другое имя" });
    expect(diffName.status).toBe(409);
    expect(await diffName.json()).toMatchObject({ error: "idempotency_conflict" });

    const diffPhoto = await create(me, { ...input, faceReferenceIds: [photo2!] });
    expect(diffPhoto.status).toBe(409);
    expect(await diffPhoto.json()).toMatchObject({ error: "idempotency_conflict" });

    // После удаления результата повтор с тем же clientId — 404 earlier_deleted.
    const del = await app.request(`/api/results/${firstSheet.resultId}`, { method: "DELETE", headers: me.headers });
    expect(del.status).toBe(200);
    const afterDelete = await create(me, input);
    expect(afterDelete.status).toBe(404);
    expect(await afterDelete.json()).toMatchObject({ error: "earlier_deleted" });
  });

  it("два одновременных POST с одним clientId: один 201, второй 409 in_progress, дубль не создаётся", async () => {
    const me = await loginAs(testDb.current.db);
    const faces = await facePhotos(me, 4);
    const clientId = crypto.randomUUID();
    const input = { faceReferenceIds: faces, bodyReferenceId: faces[0], name: "Рио", clientId };

    const [r1, r2] = await Promise.all([create(me, input), create(me, input)]);
    const byStatus = [r1, r2].sort((a, b) => a.status - b.status);
    expect(byStatus.map((r) => r.status)).toEqual([201, 409]);
    expect(await byStatus[1]!.json()).toMatchObject({ error: "in_progress" });
    expect(await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.userId, me.user.id))).toHaveLength(1);
  });

  it("F9 + F12: повтор по clientId сохраняет bodyFaceFound: false и не ломается от второго (в т.ч. удалённого) референса на тот же resultId", async () => {
    const me = await loginAs(testDb.current.db);
    const faces = await facePhotos(me, 2);
    const body = await upload(me, await plain("#1f3550", 1000, 1500));
    const clientId = crypto.randomUUID();
    const input = { faceReferenceIds: faces, bodyReferenceId: body, name: "Рио", clientId };

    const first = await create(me, input);
    expect(first.status).toBe(201);
    const firstSheet = createCharacterSheetResponseSchema.parse(await first.json());
    expect(firstSheet.bodyFaceFound).toBe(false);

    // Добавляем второй обычный (не character_sheet) удалённый референс на тот же resultId с более поздним createdAt.
    const extraRefId = newId();
    const later = new Date(Date.now() + 60_000);
    await testDb.current.db.insert(references).values({
      id: extraRefId,
      userId: me.user.id,
      source: "result",
      resultId: firstSheet.resultId,
      width: firstSheet.reference.width,
      height: firstSheet.reference.height,
      createdAt: later,
      removedAt: later,
    });

    // Повтор по clientId возвращает 200 с тем же референсом карты и bodyFaceFound: false.
    const repeat = await create(me, input);
    expect(repeat.status).toBe(200);
    const repeatSheet = createCharacterSheetResponseSchema.parse(await repeat.json());
    expect(repeatSheet.resultId).toBe(firstSheet.resultId);
    expect(repeatSheet.reference.id).toBe(firstSheet.reference.id);
    expect(repeatSheet.bodyFaceFound).toBe(false);
  });
});
