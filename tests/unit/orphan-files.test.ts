import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { fileKey, readFile, saveFile, storeProcessedImage } from "@server/files/index";
import { processImage } from "@server/files/images";
import { dropUnreferencedFiles, settleFreshWrites } from "@server/files/orphans";
import { testConfig } from "../helpers/app";

// Уборка файлов после сбоя записи: строка могла записаться (обрыв на COMMIT) — тогда файлы её.

const config = testConfig();
const userId = crypto.randomUUID();

const saved = async () => {
  const key = fileKey(userId, "thumb", crypto.randomUUID(), "webp");
  await saveFile(config, key, Buffer.from("файл"), "image/webp");
  return key;
};

/** Записи журнала, пока идёт тест. */
function journal() {
  const records: { event: string; details?: { key?: string } }[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    try {
      records.push(JSON.parse(String(chunk)));
    } catch {
      // Не запись журнала.
    }
    return true;
  });
  return { records, stop: () => stderr.mockRestore() };
}

let log: ReturnType<typeof journal>;
afterEach(() => log?.stop());

describe("dropUnreferencedFiles", () => {
  it("строка на файлы ссылается — файлы остаются; не ссылается — удаляются", async () => {
    const kept = await saved();
    await dropUnreferencedFiles(config, [kept], async () => true, "test");
    expect(await readFile(config, kept)).not.toBeNull();

    const orphan = await saved();
    await dropUnreferencedFiles(config, [orphan, null], async () => false, "test");
    expect(await readFile(config, orphan)).toBeNull();
  });

  it("базу проверить нельзя — файлы остаются, ключи в журнале; ошибка уборки наружу не выходит", async () => {
    log = journal();
    const key = await saved();
    await expect(
      dropUnreferencedFiles(config, [key], async () => {
        throw new Error("база недоступна");
      }, "test"),
    ).resolves.toBeUndefined();
    expect(await readFile(config, key)).not.toBeNull();
    expect(log.records).toContainEqual(expect.objectContaining({ event: "files.cleanup_unchecked", details: expect.objectContaining({ key }) }));
  });

  it("файл не удалился — его ключ в журнале, удалённые там не значатся", async () => {
    log = journal();
    const removed = await saved();
    // На месте файла папка: удаление не пройдёт.
    const stuck = fileKey(userId, "thumb", crypto.randomUUID(), "webp");
    mkdirSync(path.resolve(config.files.dir, stuck, "inside"), { recursive: true });
    await dropUnreferencedFiles(config, [removed, stuck], async () => false, "test");
    expect(await readFile(config, removed)).toBeNull();
    const failed = log.records.filter((record) => record.event === "files.cleanup_failed");
    expect(failed.map((record) => record.details?.key)).toEqual([stuck]);
  });
});

describe("settleFreshWrites — файлы попытки после сорванной записи", () => {
  it("одна запись сорвалась, хоть файл и сохранила, другая ещё пишет — после всех записей файлов попытки нет, наружу первая ошибка", async () => {
    const [saving, slow] = [fileKey(userId, "original", crypto.randomUUID(), "png"), fileKey(userId, "preview", crypto.randomUUID(), "webp")];
    // Хранилище сохранило файл, а ответило ошибкой.
    const savedThenFailed = saveFile(config, saving, Buffer.from("а"), "image/png").then(() => {
      throw new Error("хранилище не ответило");
    });
    const late = new Promise<void>((resolve) => setTimeout(resolve, 50)).then(() => saveFile(config, slow, Buffer.from("б"), "image/webp"));
    await expect(settleFreshWrites(config, [saving, slow], [savedThenFailed, late], "test")).rejects.toThrow("хранилище не ответило");
    expect(await readFile(config, saving)).toBeNull();
    expect(await readFile(config, slow)).toBeNull();
  });

  it("все записи прошли — файлы на месте", async () => {
    const key = fileKey(userId, "original", crypto.randomUUID(), "png");
    await settleFreshWrites(config, [key], [saveFile(config, key, Buffer.from("а"), "image/png")], "test");
    expect(await readFile(config, key)).not.toBeNull();
  });

  it("на файл ссылается строка — после сорванной записи он остаётся, ничейные файлы попытки убираются", async () => {
    const [used, own] = [fileKey(userId, "original", crypto.randomUUID(), "png"), fileKey(userId, "preview", crypto.randomUUID(), "webp")];
    await saveFile(config, used, Buffer.from("чужой"), "image/png");
    const failed = saveFile(config, own, Buffer.from("б"), "image/webp").then(() => {
      throw new Error("хранилище не ответило");
    });
    const asked: string[][] = [];
    const referenced = async (keys: readonly string[]) => {
      asked.push([...keys]);
      return keys.includes(used);
    };
    await expect(settleFreshWrites(config, [used, own], [failed], "test", referenced)).rejects.toThrow("хранилище не ответило");
    expect(asked).toEqual([[used, own]]);
    // Хоть один ключ занят — попытка не своя: не трогаем ни один, чтобы не задеть строку.
    expect(await readFile(config, used)).not.toBeNull();
  });

  it("storeProcessedImage: миниатюра не записалась — ни оригинала, ни превью этой картинки не остаётся", async () => {
    const fileId = crypto.randomUUID();
    const image = await processImage(await sharp({ create: { width: 64, height: 48, channels: 3, background: "#468" } }).png().toBuffer());
    // На месте файла миниатюры — папка: запись миниатюры сорвётся.
    mkdirSync(path.resolve(config.files.dir, fileKey(userId, "thumb", fileId, "webp")), { recursive: true });
    await expect(storeProcessedImage(config, userId, fileId, image)).rejects.toThrow();
    expect(await readFile(config, fileKey(userId, "preview", fileId, "webp"))).toBeNull();
    expect(await readFile(config, fileKey(userId, "original", fileId, "png"))).toBeNull();
  });
});
