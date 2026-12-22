import { readFileSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { references } from "@server/db/schema";
import { newId } from "@server/db/ids";
import { fileKey, readFile, saveFile } from "@server/files";
import { dropOrphanFiles } from "@server/references/upload";
import { referenceSchema, uploadedReferencesPageSchema } from "@shared/api/references";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Уборка окна «Загруженные»: удаление своих загрузок из списка (генерации их по-прежнему видят) и защита от дублей —
// тот же файл второй раз не заводит новую строку из панели.

const testDb = useTestDatabase();

const picture = (width: number, height: number, color: string) =>
  sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();

const CLIP = readFileSync(new URL("../fixtures/video/clip-640x360-16fps.mp4", import.meta.url));

type Session = Awaited<ReturnType<typeof loginAs>>;

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const { app, deps } = createTestApp(db, { clock });
  const me = await loginAs(db, { balance: 100_000 });
  const stranger = await loginAs(db, { balance: 100_000 });

  const upload = (data: Buffer, session: Session = me, name = "ref.png", type = "image/png") => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(data)], name, { type }));
    return app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  };
  const uploadOk = async (data: Buffer, session: Session = me, name?: string, type?: string) => {
    const response = await upload(data, session, name, type);
    expect([200, 201]).toContain(response.status);
    return { status: response.status, reference: referenceSchema.parse(await response.json()) };
  };
  const list = async (session: Session = me) => {
    const response = await app.request("/api/references", { headers: session.headers });
    expect(response.status).toBe(200);
    return uploadedReferencesPageSchema.parse(await response.json()).items.map((item) => item.id);
  };
  const remove = (ids: string[], session: Session = me) => app.request("/api/references/remove", jsonRequest(session.headers, { ids }));
  const restore = (ids: string[], session: Session = me) => app.request("/api/references/restore", jsonRequest(session.headers, { ids }));
  const rowsOf = (session: Session = me) => db.select().from(references).where(eq(references.userId, session.user.id));
  /** Файлы пользователя в хранилище: проигравшая гонку загрузка своих не оставляет. */
  const storedFiles = async (session: Session = me) => {
    const root = path.join(deps.config.files.dir, "u", session.user.id);
    const kinds = await readdir(root).catch(() => [] as string[]);
    const nested = await Promise.all(kinds.map(async (kind) => (await readdir(path.join(root, kind))).map((name) => `u/${session.user.id}/${kind}/${name}`)));
    return nested.flat().sort();
  };
  return { storedFiles, db, app, deps, clock, me, stranger, upload, uploadOk, list, remove, restore, rowsOf };
}

describe("POST /api/references/remove: убрать свои загрузки из списка", () => {
  it("отмеченные пропадают из «Загруженных», строки и файлы остаются; в ответе — убранные id", async () => {
    const t = await setup();
    const a = (await t.uploadOk(await picture(200, 200, "#a00"))).reference;
    const b = (await t.uploadOk(await picture(200, 200, "#0a0"))).reference;
    const c = (await t.uploadOk(await picture(200, 200, "#00a"))).reference;

    const response = await t.remove([a.id, c.id]);
    expect(response.status).toBe(200);
    expect((await response.json()).removed.sort()).toEqual([a.id, c.id].sort());
    expect(await t.list()).toEqual([b.id]);

    const rows = await t.rowsOf();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      await access(path.join(t.deps.config.files.dir, row.fileKey!));
      await access(path.join(t.deps.config.files.dir, row.thumbKey!));
    }
  });

  it("чужие и несуществующие id не трогаются и не попадают в ответ", async () => {
    const t = await setup();
    const theirs = (await t.uploadOk(await picture(200, 200, "#abc"), t.stranger)).reference;
    const response = await t.remove([theirs.id, crypto.randomUUID()]);
    expect(response.status).toBe(200);
    expect((await response.json()).removed).toEqual([]);
    expect(await t.list(t.stranger)).toEqual([theirs.id]);
    expect((await (await t.restore([theirs.id])).json()).restored).toEqual([]);
  });

  it("пустой список, кривой id и больше 100 id → 422; без входа → 401", async () => {
    const t = await setup();
    expect((await t.remove([])).status).toBe(422);
    expect((await t.remove(["abc"])).status).toBe(422);
    expect((await t.remove(Array.from({ length: 101 }, () => crypto.randomUUID()))).status).toBe(422);
    expect((await t.app.request("/api/references/remove", { method: "POST", body: JSON.stringify({ ids: [crypto.randomUUID()] }) })).status).toBe(401);
  });

  it("«Вернуть» возвращает в список на прежнее место", async () => {
    const t = await setup();
    const a = (await t.uploadOk(await picture(200, 200, "#a10"))).reference;
    const b = (await t.uploadOk(await picture(200, 200, "#a20"))).reference;
    await t.remove([a.id]);
    const response = await t.restore([a.id]);
    expect(response.status).toBe(200);
    expect((await response.json()).restored).toEqual([a.id]);
    expect(await t.list()).toEqual([b.id, a.id]);
  });

  it("прошлая генерация по-прежнему показывает убранный референс, а «Повторить» с ним запускается", async () => {
    const t = await setup();
    const ref = (await t.uploadOk(await picture(300, 300, "#5a5"))).reference;
    const first = await t.app.request("/api/generations", jsonRequest(t.me.headers, launchBody({ referenceIds: [ref.id], prompt: "до удаления" })));
    expect(first.status).toBe(201);
    const generationId = (await first.json()).generation.id;

    await t.remove([ref.id]);
    expect(await t.list()).toEqual([]);

    const details = await (await t.app.request(`/api/generations/${generationId}`, { headers: t.me.headers })).json();
    expect(details.references).toEqual([expect.objectContaining({ id: ref.id, source: "upload", thumbUrl: expect.stringMatching(/^\/files\//) })]);
    const thumb = await t.app.request(details.references[0].thumbUrl, { headers: t.me.headers });
    expect(thumb.status).toBe(200);

    const again = await t.app.request("/api/generations", jsonRequest(t.me.headers, launchBody({ referenceIds: [ref.id], prompt: "повтор" })));
    expect(again.status).toBe(201);
  });
});

describe("защита от дублей при загрузке", () => {
  it("тот же файл под другим именем → тот же референс с ответом 200, вторая строка не появляется", async () => {
    const t = await setup();
    const data = await picture(400, 300, "#357");
    const first = await t.uploadOk(data, t.me, "cat.png");
    expect(first.status).toBe(201);
    const second = await t.uploadOk(data, t.me, "кот-копия.png");
    expect(second.status).toBe(200);
    expect(second.reference).toEqual(first.reference);
    expect(await t.rowsOf()).toHaveLength(1);
    expect(await t.list()).toEqual([first.reference.id]);
  });

  it("другой файл — новый референс", async () => {
    const t = await setup();
    const a = await t.uploadOk(await picture(400, 300, "#357"));
    const b = await t.uploadOk(await picture(400, 300, "#358"));
    expect(b.status).toBe(201);
    expect(b.reference.id).not.toBe(a.reference.id);
  });

  it("чужая загрузка того же файла никогда не совпадает с моей", async () => {
    const t = await setup();
    const data = await picture(400, 300, "#246");
    const theirs = await t.uploadOk(data, t.stranger);
    const mine = await t.uploadOk(data, t.me);
    expect(mine.status).toBe(201);
    expect(mine.reference.id).not.toBe(theirs.reference.id);
    expect(await t.rowsOf()).toHaveLength(1);
  });

  it("файл, убранный из списка, при новой загрузке возвращается в список тем же референсом", async () => {
    const t = await setup();
    const data = await picture(400, 300, "#9a1");
    const first = (await t.uploadOk(data)).reference;
    await t.remove([first.id]);
    expect(await t.list()).toEqual([]);
    const again = await t.uploadOk(data);
    expect(again.reference.id).toBe(first.id);
    expect(await t.list()).toEqual([first.id]);
  });

  it("два одновременных одинаковых файла → один референс", async () => {
    const t = await setup();
    const data = await picture(600, 400, "#c3c");
    const [a, b] = await Promise.all([t.uploadOk(data), t.uploadOk(data)]);
    expect(a.reference.id).toBe(b.reference.id);
    const rows = await t.rowsOf();
    expect(rows).toHaveLength(1);
    expect(await t.storedFiles()).toEqual([rows[0]!.fileKey!, rows[0]!.thumbKey!].sort());
  });

  it("два одновременных одинаковых ролика → один референс-видео, файлы проигравшего удалены", async () => {
    const t = await setup();
    const [a, b] = await Promise.all([t.uploadOk(CLIP, t.me, "a.mp4", "video/mp4"), t.uploadOk(CLIP, t.me, "b.mp4", "video/mp4")]);
    expect(a.reference.id).toBe(b.reference.id);
    const rows = await t.rowsOf();
    expect(rows).toHaveLength(1);
    expect(await t.storedFiles()).toEqual([rows[0]!.fileKey!, rows[0]!.thumbKey!].sort());
  });

  it("видео: тот же ролик второй раз — тот же референс-видео", async () => {
    const t = await setup();
    const first = await t.uploadOk(CLIP, t.me, "clip.mp4", "video/mp4");
    expect(first.reference.kind).toBe("video");
    const second = await t.uploadOk(CLIP, t.me, "clip-2.mp4", "video/mp4");
    expect(second.status).toBe(200);
    expect(second.reference).toEqual(first.reference);
    expect(await t.rowsOf()).toHaveLength(1);
  });

  it("старые дубли без отпечатка не трогаются: список их показывает, новая загрузка заводит одну свою строку", async () => {
    const t = await setup();
    const data = await picture(400, 300, "#777");
    const first = (await t.uploadOk(data)).reference;
    const [row] = await t.db.select().from(references).where(eq(references.id, first.id));
    // Так пишет старая копия приложения: без отпечатка содержимого.
    const oldId = newId();
    await t.db.insert(references).values({ ...row!, id: oldId, contentHash: null, createdAt: t.clock.now() });
    expect((await t.list()).sort()).toEqual([first.id, oldId].sort());
    expect((await t.uploadOk(data)).reference.id).toBe(first.id);
    expect(await t.rowsOf()).toHaveLength(2);
  });
});

describe("уборка файлов после сбоя записи референса", () => {
  it("строка записалась (обрыв на COMMIT) — файлы остаются; не записалась — убираются; сбой уборки не заслоняет ошибку", async () => {
    const { deps } = createTestApp(testDb.current.db);
    const me = await loginAs(testDb.current.db);
    const saveThumb = async (id: string) => {
      const key = fileKey(me.user.id, "thumb", id, "webp");
      await saveFile(deps.config, key, await picture(32, 32, "#a84"), "image/webp");
      return key;
    };
    const saved = newId();
    const savedKey = await saveThumb(saved);
    await testDb.current.db.insert(references).values({ id: saved, userId: me.user.id, source: "upload", fileKey: savedKey, thumbKey: savedKey, width: 32, height: 32, createdAt: new Date() });
    await dropOrphanFiles(deps, saved, [savedKey]);
    expect(await readFile(deps.config, savedKey)).not.toBeNull();

    const lost = newId();
    const lostKey = await saveThumb(lost);
    await dropOrphanFiles(deps, lost, [lostKey]);
    expect(await readFile(deps.config, lostKey)).toBeNull();

    const broken = { ...deps, db: { select: () => { throw new Error("база недоступна"); } } } as unknown as typeof deps;
    await expect(dropOrphanFiles(broken, newId(), [lostKey])).resolves.toBeUndefined();
  });

  it("картинка: миниатюра не сохранилась — сохранённый файл референса убран, строки нет", async () => {
    const t = await setup();
    // Папку миниатюр человека не создать: на её месте файл.
    const userDir = path.join(t.deps.config.files.dir, "u", t.me.user.id);
    mkdirSync(userDir, { recursive: true });
    writeFileSync(path.join(userDir, "thumb"), "");
    expect((await t.upload(await picture(300, 300, "#1a6"))).status).toBe(500);
    expect(await t.rowsOf()).toEqual([]);
    expect(await readdir(path.join(userDir, "reference")).catch(() => [])).toEqual([]);
  });

  it("картинка: база отказала во вставке — оба файла убраны", async () => {
    const t = await setup();
    await t.db.execute(sql`create function references_refuse() returns trigger language plpgsql as $$ begin raise exception 'отказ базы'; end $$`);
    await t.db.execute(sql`create trigger references_refuse before insert on "references" for each row execute function references_refuse()`);
    try {
      expect((await t.upload(await picture(300, 300, "#2b7"))).status).toBe(500);
    } finally {
      await t.db.execute(sql`drop trigger references_refuse on "references"`);
      await t.db.execute(sql`drop function references_refuse()`);
    }
    expect(await t.storedFiles()).toEqual([]);
  });
});
