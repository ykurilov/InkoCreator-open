import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, gt, sql } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { characterSheets, generationReferences, generations, references, results, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { readFile, saveFile } from "@server/files/index";
import { SHEET_LAYOUT } from "@server/character-sheets/layout";
import { buildCharacterSheet, deleteCharacterSheet, findCharacterSheets, markCharacterSheet, restoreCharacterSheet, SHEETS_FOUND_BY_NAME, SHEETS_SHOWN } from "@server/character-sheets/sheets";
import {
  CHARACTER_SHEET_MODEL_ID,
  buildCharacterSheetInputSchema,
  markCharacterSheetInputSchema,
  type BuildCharacterSheetOutput,
  type CharacterSheetChangeOutput,
  type FindCharacterSheetsOutput,
  type MarkCharacterSheetOutput,
} from "@shared/api/character-sheets";
import { feedPageSchema } from "@shared/api/feed";
import { referenceSchema, uploadedReferencesPageSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Карта персонажа для навыка «Кино»: агент собирает её из пяти своих фото пользователя инструментом
// build_character_sheet, находит готовые в следующих чатах инструментом find_character_sheets.
// Карта — обычная работа в ленте (бесплатная склейка без модели), её referenceId годится в referenceIds генерации.
// Карты, собранные до этого, остались загрузками-референсами: они по-прежнему находятся и берутся.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;

async function uploadPhoto(session: Session, color: string, width = 900, height = 1200) {
  const png = await sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
  const form = new FormData();
  form.append("file", new File([new Uint8Array(png)], "photo.png", { type: "image/png" }));
  const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  // Те же фото второй раз — те же референсы (200): дубли не заводятся.
  expect([200, 201]).toContain(response.status);
  return referenceSchema.parse(await response.json()).id;
}

async function fivePhotos(session: Session) {
  const faces = [];
  for (const color of ["#5b7fa6", "#6f9a6a", "#a6735b", "#7d6aa0"]) faces.push(await uploadPhoto(session, color));
  return { faceReferenceIds: faces, bodyReferenceId: await uploadPhoto(session, "#1f3550", 1000, 1500) };
}

const build = (ownerId: string, input: unknown) => buildCharacterSheet(deps, ownerId, input as never);
const find = (ownerId: string, input: { name?: string } = {}) => findCharacterSheets(deps, ownerId, input.name).then((sheets) => ({ status: "ok" as const, sheets }));
const deleteSheet = (ownerId: string, referenceId: string) => deleteCharacterSheet(deps, ownerId, referenceId);
const markSheet = (ownerId: string, input: { referenceId: string; name: string }) => markCharacterSheet(deps, ownerId, input);
const restoreSheet = (ownerId: string, referenceId: string) => restoreCharacterSheet(deps, ownerId, referenceId);
const uploadedOf = async (session: Session) =>
  uploadedReferencesPageSchema.parse(await (await app.request("/api/references?limit=50", { headers: session.headers })).json()).items;
const feedIdsOf = async (session: Session) =>
  feedPageSchema.parse(await (await app.request("/api/feed", { headers: session.headers })).json()).items.map((item) => item.id);

describe("карта персонажа: инструменты агента", () => {
  it("собирает карту из пяти своих фото: работа в ленте, бесплатно, живым событием", async () => {
    const me = await loginAs(testDb.current.db, { balance: 500 });
    const photos = await fivePhotos(me);
    const events: AppEvent[] = [];
    const stop = deps.bus.subscribe(me.user.id, (event) => events.push(event));
    const output = await build(me.user.id, photos);
    stop();
    expect(output).toMatchObject({ status: "ok", width: SHEET_LAYOUT.width, height: SHEET_LAYOUT.height });
    if (output.status !== "ok") throw new Error("карта не собралась");

    // Работа: готовая картинка без цены, оригинал — PNG без потерь.
    const [result] = await testDb.current.db.select().from(results).where(eq(results.id, output.resultId));
    expect(result).toMatchObject({ userId: me.user.id, kind: "image", status: "ready", width: SHEET_LAYOUT.width, height: SHEET_LAYOUT.height });
    expect(await sharp((await readFile(deps.config, result!.originalKey!))!.data).metadata()).toMatchObject({ format: "png" });
    const [generation] = await testDb.current.db.select().from(generations).where(eq(generations.id, result!.generationId));
    expect(generation).toMatchObject({
      modelId: CHARACTER_SHEET_MODEL_ID,
      status: "completed",
      priceTotal: 0,
    });
    const [user] = await testDb.current.db.select().from(users).where(eq(users.id, me.user.id));
    expect(user!.balance).toBe(500);

    // Из каких фото собрана — по порядку: четыре лица, потом фото по пояс.
    const links = await testDb.current.db.select().from(generationReferences).where(eq(generationReferences.generationId, generation!.id));
    expect(links.sort((a, b) => a.position - b.position).map((link) => link.referenceId)).toEqual([...photos.faceReferenceIds, photos.bodyReferenceId]);

    // Референс карты — ссылка на работу, как «Как референс» из просмотра; строка карты помечает его.
    const [reference] = await testDb.current.db.select().from(references).where(eq(references.id, output.referenceId));
    expect(reference).toMatchObject({ userId: me.user.id, source: "result", resultId: output.resultId });
    const [sheet] = await testDb.current.db.select().from(characterSheets).where(eq(characterSheets.referenceId, output.referenceId));
    expect(sheet).toMatchObject({ userId: me.user.id });

    // Карточка пришла в ленту живым событием и лежит в ленте.
    const live = events.find((event) => event.type === "result");
    expect(live).toMatchObject({ data: { id: output.resultId, status: "ready", modelId: CHARACTER_SHEET_MODEL_ID } });
    const feed = feedPageSchema.parse(await (await app.request("/api/feed", { headers: me.headers })).json());
    expect(feed.items.map((item) => item.id)).toContain(output.resultId);

    // Скачивается оригинал.
    const download = await app.request(`/api/results/${output.resultId}/download`, { headers: me.headers });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");

  });

  it("запись карты в базу сорвалась — её файлы (оригинал, превью, миниатюра) не остаются сиротами", async () => {
    const me = await loginAs(testDb.current.db, { balance: 500 });
    const photos = await fivePhotos(me);
    const filesOf = (kind: string) => {
      const dir = path.resolve(deps.config.files.dir, "u", me.user.id, kind);
      return existsSync(dir) ? readdirSync(dir).sort() : [];
    };
    const before = { original: filesOf("original"), preview: filesOf("preview"), thumb: filesOf("thumb") };
    await testDb.current.db.execute(
      sql.raw(`create function sheet_refuse() returns trigger language plpgsql as $$ begin
        if new.name = 'сбой записи' then raise exception 'отказ базы'; end if; return new; end $$`),
    );
    await testDb.current.db.execute(sql`create trigger sheet_refuse before insert on character_sheets for each row execute function sheet_refuse()`);
    try {
      await expect(build(me.user.id, { ...photos, name: "сбой записи" })).rejects.toMatchObject({ cause: { message: "отказ базы" } });
    } finally {
      await testDb.current.db.execute(sql`drop trigger sheet_refuse on character_sheets`);
      await testDb.current.db.execute(sql`drop function sheet_refuse()`);
    }
    expect({ original: filesOf("original"), preview: filesOf("preview"), thumb: filesOf("thumb") }).toEqual(before);
  });

  it("поправки кадров: та же карта из тех же фото меняется только поправкой, faceFound — где нашлось лицо", async () => {
    const me = await loginAs(testDb.current.db);
    // Настоящее лицо — фото астронавта NASA (общественное достояние) на цветном фоне; остальные фото — заливка без лица.
    const astronaut = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: "#8aa0b0" } })
      .composite([{ input: readFileSync("tests/fixtures/images/astronaut.webp"), left: 344, top: 500 }])
      .png()
      .toBuffer();
    const form = new FormData();
    form.append("file", new File([new Uint8Array(astronaut)], "face.png", { type: "image/png" }));
    const face = referenceSchema.parse(await (await app.request("/api/references", { method: "POST", headers: me.headers, body: form })).json()).id;
    const photos = await fivePhotos(me);
    const input = { ...photos, faceReferenceIds: [face, ...photos.faceReferenceIds.slice(1)] };

    const base = await build(me.user.id, input);
    expect(base).toMatchObject({ status: "ok", faceFound: [true, false, false, false, false] });
    const again = await build(me.user.id, input);
    const adjusted = await build(me.user.id, { ...input, faceFraming: [{ cell: 1, zoom: 1.3, shiftY: -0.1 }], bodyFraming: { width: 1.2 } });
    if (base.status !== "ok" || again.status !== "ok" || adjusted.status !== "ok") throw new Error("карта не собралась");
    const original = async (resultId: string) => {
      const [result] = await testDb.current.db.select().from(results).where(eq(results.id, resultId));
      return (await readFile(deps.config, result!.originalKey!))!.data;
    };
    expect((await original(again.resultId)).equals(await original(base.resultId))).toBe(true);
    expect((await original(adjusted.resultId)).equals(await original(base.resultId))).toBe(false);

    // Поправки вне пределов схема не пропускает.
    expect(buildCharacterSheetInputSchema.safeParse({ ...input, faceFraming: [{ cell: 5 }] }).success).toBe(false);
    expect(buildCharacterSheetInputSchema.safeParse({ ...input, faceFraming: [{ cell: 1, zoom: 3 }] }).success).toBe(false);
    expect(buildCharacterSheetInputSchema.safeParse({ ...input, bodyFraming: { shiftX: 0.9 } }).success).toBe(false);
  });

  it("правка — новая карта из изменённого набора фото, старая остаётся", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const first = await build(me.user.id, photos);
    const another = await uploadPhoto(me, "#aa3344");
    const faces = [...photos.faceReferenceIds];
    faces[2] = another;
    const second = await build(me.user.id, { faceReferenceIds: faces, bodyReferenceId: photos.bodyReferenceId });
    if (first.status !== "ok" || second.status !== "ok") throw new Error("карта не собралась");
    expect(second.resultId).not.toBe(first.resultId);

    const feed = feedPageSchema.parse(await (await app.request("/api/feed", { headers: me.headers })).json());
    expect(feed.items.map((item) => item.id)).toEqual(expect.arrayContaining([first.resultId, second.resultId]));
    const found = await find(me.user.id);
    expect(found.sheets[0]).toMatchObject({ resultId: second.resultId, photos: { faceReferenceIds: faces, bodyReferenceId: photos.bodyReferenceId } });
    expect(found.sheets[1]).toMatchObject({ resultId: first.resultId, photos });
  });

  it("удалённая из ленты карта не находится и пропадает из «Загруженных»", async () => {
    const me = await loginAs(testDb.current.db);
    const kept = await build(me.user.id, await fivePhotos(me));
    const removed = await build(me.user.id, await fivePhotos(me));
    if (kept.status !== "ok" || removed.status !== "ok") throw new Error("карта не собралась");
    expect((await app.request(`/api/results/${removed.resultId}`, { method: "DELETE", headers: me.headers })).status).toBe(200);
    expect((await find(me.user.id)).sheets.map((sheet) => sheet.resultId)).toEqual([kept.resultId]);

    const ids = (await uploadedOf(me)).map((item) => item.id);
    expect(ids).toContain(kept.referenceId);
    expect(ids).not.toContain(removed.referenceId);
  });

  it("старая карта — загрузка-референс без работы — по-прежнему находится и видна в «Из загруженных»", async () => {
    const me = await loginAs(testDb.current.db);
    const legacy = await uploadPhoto(me, "#ffffff", 2000, 1300);
    await testDb.current.db.insert(characterSheets).values({ referenceId: legacy, userId: me.user.id });
    const built = await build(me.user.id, await fivePhotos(me));
    if (built.status !== "ok") throw new Error("карта не собралась");

    const found = await find(me.user.id);
    expect(found.sheets.map((sheet) => sheet.referenceId)).toEqual([built.referenceId, legacy]);
    expect(found.sheets[1]).toMatchObject({ referenceId: legacy, resultId: null, photos: null, width: 2000, height: 1300 });

    const uploaded = uploadedReferencesPageSchema.parse(await (await app.request("/api/references?limit=50", { headers: me.headers })).json());
    expect(uploaded.items.map((item) => item.id)).toContain(legacy);
  });

  it("готовые карты находятся в следующих чатах: новые первыми, чужих нет", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    expect(await find(me.user.id)).toEqual({ status: "ok", sheets: [] });

    const first = await build(me.user.id, await fivePhotos(me));
    const second = await build(me.user.id, await fivePhotos(me));
    await build(other.user.id, await fivePhotos(other));
    if (first.status !== "ok" || second.status !== "ok") throw new Error("карта не собралась");

    const found = await find(me.user.id);
    expect(found.status).toBe("ok");
    if (found.status !== "ok") return;
    expect(found.sheets.map((sheet) => sheet.referenceId)).toEqual([second.referenceId, first.referenceId]);
    expect(found.sheets[0]).toMatchObject({ width: SHEET_LAYOUT.width, height: SHEET_LAYOUT.height, createdAt: expect.any(String) });

  });

  it("чужое или несуществующее фото — ошибка, карта не создаётся", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const foreign = await uploadPhoto(other, "#123456");
    const output = await build(me.user.id, { ...photos, faceReferenceIds: [...photos.faceReferenceIds.slice(0, 3), foreign] });
    expect(output).toMatchObject({ status: "error", code: "not_found" });
    expect(await build(me.user.id, { ...photos, bodyReferenceId: newId() })).toMatchObject({ status: "error", code: "not_found" });
    expect(await find(me.user.id)).toEqual({ status: "ok", sheets: [] });
  });

  it("убранная загрузка и удалённая работа — как неизвестный id: агент мог запомнить старый id из чата", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const sheet = await build(me.user.id, { ...photos, name: "Рио" });
    if (sheet.status !== "ok") throw new Error("карта не собралась");
    const [removedFace] = photos.faceReferenceIds;
    expect((await app.request("/api/references/remove", jsonRequest(me.headers, { ids: [removedFace] }))).status).toBe(200);
    expect(await build(me.user.id, photos)).toMatchObject({ status: "error", code: "not_found" });
    // Удалённая работа: её референс — сама карта.
    expect((await app.request(`/api/results/${sheet.resultId}`, { method: "DELETE", headers: me.headers })).status).toBe(200);
    const withDeletedWork = { ...photos, faceReferenceIds: [sheet.referenceId, ...photos.faceReferenceIds.slice(1)] };
    expect(await build(me.user.id, withDeletedWork)).toMatchObject({ status: "error", code: "not_found" });
  });

  it("одно и то же фото дважды среди лиц — одна ячейка, карта собирается; фото тела может быть и среди лиц", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const [first, second, third] = photos.faceReferenceIds;
    const output = await build(me.user.id, { faceReferenceIds: [first, second, third, first], bodyReferenceId: first, name: "Рио" });
    expect(output).toMatchObject({ status: "ok" });
    if (output.status !== "ok") throw new Error("карта не собралась");
    expect(output.faceFound).toHaveLength(4);
    expect((await find(me.user.id)).sheets[0]!.photos).toEqual({ faceReferenceIds: [first, second, third], bodyReferenceId: first });
  });

  it("файл фото не читается как картинка — ошибка not_image, карта не создаётся", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const [row] = await testDb.current.db.select().from(references).where(eq(references.id, photos.faceReferenceIds[2]!));
    await saveFile(deps.config, row!.fileKey!, Buffer.from("not an image"), "image/webp");
    const output = await build(me.user.id, photos);
    expect(output).toMatchObject({ status: "error", code: "not_image" });
    if (output.status === "error") expect(output.message).toContain(photos.faceReferenceIds[2]);
    expect(await find(me.user.id)).toEqual({ status: "ok", sheets: [] });
  });

  it("у карты имя — чья она: сборка его записывает, поиск отдаёт; у старой карты без имени — null", async () => {
    const me = await loginAs(testDb.current.db);
    const legacy = await uploadPhoto(me, "#fefefe", 2000, 1300);
    await testDb.current.db.insert(characterSheets).values({ referenceId: legacy, userId: me.user.id });
    const built = await build(me.user.id, { ...(await fivePhotos(me)), name: "Рио" });
    if (built.status !== "ok") throw new Error("карта не собралась");

    const found = await find(me.user.id);
    expect(found.sheets.map((sheet) => [sheet.referenceId, sheet.name])).toEqual([
      [built.referenceId, "Рио"],
      [legacy, null],
    ]);
  });

  it("старая карта находится по имени, даже когда новых много; без имени — свежие в пределе", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const old = await build(me.user.id, { ...photos, name: "Рио Ферде" });
    if (old.status !== "ok") throw new Error("карта не собралась");
    for (let index = 0; index < SHEETS_SHOWN; index++) await build(me.user.id, { ...photos, name: `Гость ${index}` });

    const recent = await find(me.user.id);
    expect(recent.sheets).toHaveLength(SHEETS_SHOWN);
    expect(recent.sheets.map((sheet) => sheet.referenceId)).not.toContain(old.referenceId);

    const byName = await find(me.user.id, { name: "рио" });
    expect(byName.sheets.map((sheet) => sheet.referenceId)).toEqual([old.referenceId]);
    expect((await find(me.user.id, { name: "%" })).sheets).toEqual([]);
  });

  it("по имени предел шире: все тёзки до своего предела, без имени — прежние несколько", async () => {
    const me = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    for (let index = 0; index < SHEETS_SHOWN + 2; index++) await build(me.user.id, { ...photos, name: `Рио ${index}` });
    expect(SHEETS_FOUND_BY_NAME).toBeGreaterThan(SHEETS_SHOWN);
    expect((await find(me.user.id, { name: "рио" })).sheets).toHaveLength(SHEETS_SHOWN + 2);
    expect((await find(me.user.id)).sheets).toHaveLength(SHEETS_SHOWN);
  });

  it("фото карты — только у собранной склейкой: у отмеченной работы модели и у набора без лица их нет", async () => {
    const me = await loginAs(testDb.current.db);
    const fromModel = await build(me.user.id, { ...(await fivePhotos(me)), name: "Рио" });
    const partial = await build(me.user.id, { ...(await fivePhotos(me)), name: "Алексей" });
    if (fromModel.status !== "ok" || partial.status !== "ok") throw new Error("карта не собралась");
    const generationOf = async (resultId: string) =>
      (await testDb.current.db.select({ id: results.generationId }).from(results).where(eq(results.id, resultId)))[0]!.id;
    // Первая — как обычная работа модели, отмеченная картой: её референсы — не лица и не фото в полный рост.
    await testDb.current.db.update(generations).set({ modelId: "gpt-image-2.5-flare" }).where(eq(generations.id, await generationOf(fromModel.resultId)));
    // У второй из пяти фото осталось одно: ни лица, ни тела отдельно.
    await testDb.current.db
      .delete(generationReferences)
      .where(and(eq(generationReferences.generationId, await generationOf(partial.resultId)), gt(generationReferences.position, 0)));

    const found = await find(me.user.id);
    expect(found.sheets.map((sheet) => [sheet.resultId, sheet.photos])).toEqual([
      [partial.resultId, null],
      [fromModel.resultId, null],
    ]);
  });

  it("готовый лист из загрузок отмечается картой с именем, имя готовой карты меняется", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const sheetFile = await uploadPhoto(me, "#eeeeee", 2000, 1300);

    const marked = await markSheet(me.user.id, { referenceId: sheetFile, name: "Алексей" });
    expect(marked).toMatchObject({ status: "ok", referenceId: sheetFile, name: "Алексей" });
    expect((await find(me.user.id)).sheets).toEqual([expect.objectContaining({ referenceId: sheetFile, name: "Алексей", resultId: null, width: 2000 })]);
    expect((await uploadedOf(me)).find((item) => item.id === sheetFile)).toMatchObject({ characterSheet: true });

    // Повтор с другим именем — переименование, вторая карта не заводится.
    expect(await markSheet(me.user.id, { referenceId: sheetFile, name: "Рио" })).toMatchObject({ status: "ok", name: "Рио" });
    expect((await find(me.user.id)).sheets.map((sheet) => sheet.name)).toEqual(["Рио"]);

    // Собранную карту тоже можно переименовать.
    const built = await build(me.user.id, { ...(await fivePhotos(me)), name: "Рио" });
    if (built.status !== "ok") throw new Error("карта не собралась");
    await markSheet(me.user.id, { referenceId: built.referenceId, name: "Алексей" });
    expect((await find(me.user.id)).sheets.map((sheet) => [sheet.referenceId, sheet.name])).toEqual([
      [built.referenceId, "Алексей"],
      [sheetFile, "Рио"],
    ]);

    // Чужая или несуществующая картинка — not_found.
    expect(await markSheet(other.user.id, { referenceId: sheetFile, name: "Чужой" })).toMatchObject({ status: "error", code: "not_found" });
    expect(await markSheet(me.user.id, { referenceId: newId(), name: "Нет" })).toMatchObject({ status: "error", code: "not_found" });
    // id работы вместо загрузки (карта, сгенерированная моделью) — подсказка взять её как обычную работу.
    const asWork = await markSheet(me.user.id, { referenceId: built.resultId, name: "Алексей" });
    expect(asWork).toMatchObject({ status: "error", code: "not_found" });
    expect(asWork.status === "error" && asWork.message).toMatch(/referenceResultIds/);
    expect((await find(other.user.id)).sheets).toEqual([]);
  });

  it("вход: имя карты обязательно и не пустое", () => {
    const id = () => crypto.randomUUID();
    const photos = { faceReferenceIds: [id(), id(), id(), id()], bodyReferenceId: id() };
    expect(buildCharacterSheetInputSchema.safeParse(photos).success).toBe(false);
    expect(buildCharacterSheetInputSchema.safeParse({ ...photos, name: "  " }).success).toBe(false);
    expect(buildCharacterSheetInputSchema.safeParse({ ...photos, name: "Рио" }).success).toBe(true);
    expect(markCharacterSheetInputSchema.safeParse({ referenceId: id(), name: "" }).success).toBe(false);
  });

  it("вход: от одного до четырёх лиц и одно фото тела — id загрузок", () => {
    const id = () => crypto.randomUUID();
    const ok = (input: object) => buildCharacterSheetInputSchema.safeParse({ name: "Рио", ...input }).success;
    expect(ok({ faceReferenceIds: [id(), id(), id(), id()], bodyReferenceId: id() })).toBe(true);
    expect(ok({ faceReferenceIds: [id()], bodyReferenceId: id() })).toBe(true);
    // Без лиц, больше четырёх лиц или без тела — нет.
    expect(ok({ faceReferenceIds: [], bodyReferenceId: id() })).toBe(false);
    expect(ok({ faceReferenceIds: [id(), id(), id(), id(), id()], bodyReferenceId: id() })).toBe(false);
    expect(ok({ faceReferenceIds: [id(), id()] })).toBe(false);
  });
});

const sheetPhotosOf = async (resultId: string) => {
  const [result] = await testDb.current.db.select().from(results).where(eq(results.id, resultId));
  const links = await testDb.current.db.select().from(generationReferences).where(eq(generationReferences.generationId, result!.generationId));
  return links.sort((a, b) => a.position - b.position).map((link) => link.referenceId);
};

describe("карта персонажа в окне «Загруженные»", () => {
  it("карта рядом с фото, новая первой, с пометкой и миниатюрой работы; чужих карт нет", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const sheet = await build(me.user.id, photos);
    await build(other.user.id, await fivePhotos(other));
    if (sheet.status !== "ok") throw new Error("карта не собралась");

    const items = await uploadedOf(me);
    expect(items).toHaveLength(6);
    expect(items[0]).toMatchObject({
      id: sheet.referenceId,
      source: "result",
      kind: "image",
      characterSheet: true,
      width: SHEET_LAYOUT.width,
      height: SHEET_LAYOUT.height,
      thumbUrl: expect.stringMatching(/^\/files\//),
    });
    expect((await app.request(items[0]!.thumbUrl!, { headers: me.headers })).status).toBe(200);
    expect(items.slice(1).every((item) => item.source === "upload" && !item.characterSheet)).toBe(true);
    // «Как референс» из просмотра — тоже референс работы карты, но не карта: второй раз в окне её нет.
    const copy = await app.request("/api/references/from-result", jsonRequest(me.headers, { resultId: sheet.resultId }));
    expect(copy.ok).toBe(true);
    expect((await uploadedOf(me)).filter((item) => item.source === "result")).toHaveLength(1);
  });

  it("«Убрать лишние» убирает карту из окна и из поиска агента, «Вернуть» возвращает; чужую не трогает", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const sheet = await build(me.user.id, await fivePhotos(me));
    if (sheet.status !== "ok") throw new Error("карта не собралась");

    const foreign = await app.request("/api/references/remove", jsonRequest(other.headers, { ids: [sheet.referenceId] }));
    expect((await foreign.json()).removed).toEqual([]);
    expect((await uploadedOf(me)).map((item) => item.id)).toContain(sheet.referenceId);

    const removed = await app.request("/api/references/remove", jsonRequest(me.headers, { ids: [sheet.referenceId] }));
    expect((await removed.json()).removed).toEqual([sheet.referenceId]);
    expect((await uploadedOf(me)).map((item) => item.id)).not.toContain(sheet.referenceId);
    expect((await find(me.user.id)).sheets).toEqual([]);
    // Работа в ленте остаётся: убрано только из окна.
    expect(await feedIdsOf(me)).toContain(sheet.resultId);

    const restored = await app.request("/api/references/restore", jsonRequest(me.headers, { ids: [sheet.referenceId] }));
    expect((await restored.json()).restored).toEqual([sheet.referenceId]);
    expect((await uploadedOf(me))[0]!.id).toBe(sheet.referenceId);
    expect((await find(me.user.id)).sheets.map((found) => found.referenceId)).toEqual([sheet.referenceId]);
  });
});

describe("карта персонажа: удаление агентом", () => {
  it("удаляет как вручную: пропадает из ленты, «Загруженных» и поиска; прошлая генерация и «Повторить» целы; возвращается", async () => {
    const me = await loginAs(testDb.current.db, { balance: 100_000 });
    const sheet = await build(me.user.id, await fivePhotos(me));
    if (sheet.status !== "ok") throw new Error("карта не собралась");
    const launched = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ referenceIds: [sheet.referenceId], prompt: "с картой" })));
    expect(launched.status).toBe(201);
    const generationId = (await launched.json()).generation.id;

    const events: AppEvent[] = [];
    const stop = deps.bus.subscribe(me.user.id, (event) => events.push(event));
    expect(await deleteSheet(me.user.id, sheet.referenceId)).toEqual({ status: "ok", referenceId: sheet.referenceId, resultId: sheet.resultId });
    stop();
    expect(events).toContainEqual({ type: "result-deleted", data: { id: sheet.resultId } });
    expect(await feedIdsOf(me)).not.toContain(sheet.resultId);
    expect((await uploadedOf(me)).map((item) => item.id)).not.toContain(sheet.referenceId);
    expect((await find(me.user.id)).sheets).toEqual([]);
    // Повтор безвреден.
    expect(await deleteSheet(me.user.id, sheet.referenceId)).toMatchObject({ status: "ok" });

    const details = await (await app.request(`/api/generations/${generationId}`, { headers: me.headers })).json();
    expect(details.references).toEqual([expect.objectContaining({ id: sheet.referenceId, thumbUrl: expect.stringMatching(/^\/files\//) })]);
    const again = await app.request("/api/generations", jsonRequest(me.headers, launchBody({ referenceIds: [sheet.referenceId], prompt: "повтор" })));
    expect(again.status).toBe(201);

    const restoredEvents: AppEvent[] = [];
    const stopRestored = deps.bus.subscribe(me.user.id, (event) => restoredEvents.push(event));
    expect(await restoreSheet(me.user.id, sheet.referenceId)).toMatchObject({ status: "ok", resultId: sheet.resultId });
    stopRestored();
    expect(restoredEvents).toContainEqual({ type: "result-restored", data: expect.objectContaining({ id: sheet.resultId }) });
    expect(await feedIdsOf(me)).toContain(sheet.resultId);
    expect((await uploadedOf(me)).map((item) => item.id)).toContain(sheet.referenceId);
    expect((await find(me.user.id)).sheets.map((found) => found.referenceId)).toEqual([sheet.referenceId]);
  });

  it("старая карта-загрузка удаляется пометкой «убрана из загруженных» и возвращается", async () => {
    const me = await loginAs(testDb.current.db);
    const legacy = await uploadPhoto(me, "#fefefe", 2000, 1300);
    await testDb.current.db.insert(characterSheets).values({ referenceId: legacy, userId: me.user.id });

    expect(await deleteSheet(me.user.id, legacy)).toEqual({ status: "ok", referenceId: legacy, resultId: null });
    expect((await uploadedOf(me)).map((item) => item.id)).not.toContain(legacy);
    expect((await find(me.user.id)).sheets).toEqual([]);

    expect(await restoreSheet(me.user.id, legacy)).toMatchObject({ status: "ok" });
    expect((await uploadedOf(me)).find((item) => item.id === legacy)).toMatchObject({ characterSheet: true });
    expect((await find(me.user.id)).sheets.map((found) => found.referenceId)).toEqual([legacy]);
  });

  it("чужая, несуществующая карта и простое фото — not_found, ничего не меняется", async () => {
    const me = await loginAs(testDb.current.db);
    const other = await loginAs(testDb.current.db);
    const photos = await fivePhotos(me);
    const sheet = await build(me.user.id, photos);
    if (sheet.status !== "ok") throw new Error("карта не собралась");

    expect(await deleteSheet(other.user.id, sheet.referenceId)).toMatchObject({ status: "error", code: "not_found" });
    expect(await restoreSheet(other.user.id, sheet.referenceId)).toMatchObject({ status: "error", code: "not_found" });
    expect(await deleteSheet(me.user.id, newId())).toMatchObject({ status: "error", code: "not_found" });
    expect(await deleteSheet(me.user.id, photos.bodyReferenceId)).toMatchObject({ status: "error", code: "not_found" });

    expect(await feedIdsOf(me)).toContain(sheet.resultId);
    expect((await uploadedOf(me)).map((item) => item.id)).toEqual(expect.arrayContaining([sheet.referenceId, photos.bodyReferenceId]));
    expect((await find(me.user.id)).sheets.map((found) => found.referenceId)).toEqual([sheet.referenceId]);
  });
});
