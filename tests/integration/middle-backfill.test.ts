import { stat } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { results } from "@server/db/schema";
import { deleteFiles, saveResultImage } from "@server/files";
import { backfillMiddleImages } from "@server/files/middle-backfill";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Догонка среднего размера (рамка 960×1280) у старых работ: делается из превью, порциями, повторный запуск пропускает готовые.

const testDb = useTestDatabase();

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#4a8" } }).png().toBuffer();

async function setup() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const me = await loginAs(db, { balance: 100_000 });
  const file = (key: string) => path.join(deps.config.files.dir, key);

  /** Готовая работа «как до среднего размера»: превью и миниатюра есть, среднего нет ни в базе, ни в хранилище. */
  async function oldWork(width = 2400, height = 1800) {
    const created = await (await app.request("/api/generations", jsonRequest(me.headers, launchBody({ count: 1 })))).json();
    const id: string = created.results[0].id;
    const saved = await saveResultImage(deps.config, { userId: me.user.id, resultId: id, data: await picture(width, height) });
    await deleteFiles(deps.config, [saved.middleKey]);
    await db
      .update(results)
      .set({ status: "ready", originalKey: saved.originalKey, previewKey: saved.previewKey, thumbKey: saved.thumbKey, thumbhash: saved.thumbhash, width, height })
      .where(eq(results.id, id));
    return { id, saved };
  }
  const row = async (id: string) => (await db.select().from(results).where(eq(results.id, id)))[0]!;
  const run = (lines: string[] = []) => backfillMiddleImages({ db, config: deps.config }, { batchSize: 2, concurrency: 2, log: (line) => lines.push(line) });

  return { db, app, deps, me, file, oldWork, row, run };
}

describe("догонка среднего размера у старых работ", () => {
  it("делает средний из превью в рамке 960×1280 и записывает ключ; пишет прогресс", async () => {
    const t = await setup();
    const works = [await t.oldWork(), await t.oldWork(1800, 2400), await t.oldWork(1080, 1920)];
    const expected = [[960, 720], [960, 1280], [720, 1280]];
    const lines: string[] = [];

    const report = await t.run(lines);

    expect(report).toMatchObject({ made: 3, failed: 0 });
    for (const [index, { id, saved }] of works.entries()) {
      const { middleKey, previewKey } = await t.row(id);
      expect(middleKey).toBe(previewKey!.replace("/preview/", "/middle/"));
      const meta = await sharp(t.file(middleKey!)).metadata();
      expect(meta.format).toBe("webp");
      expect([meta.width, meta.height]).toEqual(expected[index]);
      expect(saved.previewKey).toBe(previewKey);
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toMatch(/3/);
  });

  it("повторный запуск пропускает готовые: ничего не переписывает", async () => {
    const t = await setup();
    const { id } = await t.oldWork();
    await t.run();
    const middleKey = (await t.row(id)).middleKey!;
    const before = (await stat(t.file(middleKey))).mtimeMs;

    const again = await t.run();

    expect(again).toMatchObject({ made: 0, failed: 0 });
    expect((await stat(t.file(middleKey))).mtimeMs).toBe(before);
  });

  it("новые работы уже со средним — их не трогает", async () => {
    const t = await setup();
    await t.run();
    const created = await (await t.app.request("/api/generations", jsonRequest(t.me.headers, launchBody({ count: 1 })))).json();
    const id: string = created.results[0].id;
    const saved = await saveResultImage(t.deps.config, { userId: t.me.user.id, resultId: id, data: await picture(1200, 900) });
    await t.db.update(results).set({ status: "ready", ...saved }).where(eq(results.id, id));
    const before = (await stat(t.file(saved.middleKey))).mtimeMs;

    expect(await t.run()).toMatchObject({ made: 0, failed: 0 });
    expect((await stat(t.file(saved.middleKey))).mtimeMs).toBe(before);
  });

  it("превью нет в хранилище — работа пропускается и считается сбоем, остальные делаются", async () => {
    const t = await setup();
    await t.run();
    const broken = await t.oldWork();
    const fine = await t.oldWork();
    await deleteFiles(t.deps.config, [broken.saved.previewKey]);

    const report = await t.run();

    expect(report).toMatchObject({ made: 1, failed: 1 });
    expect((await t.row(broken.id)).middleKey).toBeNull();
    expect((await t.row(fine.id)).middleKey).not.toBeNull();
  });

  it("работы в процессе и неудачные пропускаются", async () => {
    const t = await setup();
    // Сбои прошлых тестов (работа без превью) повторяются каждым запуском — это база для сравнения.
    const before = await t.run();
    const created = await (await t.app.request("/api/generations", jsonRequest(t.me.headers, launchBody({ count: 2 })))).json();
    await t.db.update(results).set({ status: "failed", failureCode: "content_rejected" }).where(eq(results.id, created.results[1].id));

    expect(await t.run()).toEqual({ made: 0, failed: before.failed });
  });
});
