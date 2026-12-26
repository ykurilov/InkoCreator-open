import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveFile, saveResultImage, signedUrl, storageFor } from "@server/files";
import { createDiskStorage } from "@server/files/disk";
import { copyFilesToS3 } from "@server/files/copy-to-s3";
import { createS3Client, createS3Storage, listS3Objects } from "@server/files/s3";
import { fileKey, type FileStorage, type OpenedFile } from "@server/files/storage";
import { createTestApp, testConfig } from "../helpers/app";
import { createTestS3, type TestS3 } from "../helpers/s3";

// Хранилище файлов в бакете S3 (server/files/s3.ts) против S3-совместимого сервера в Docker или, с TEST_S3_*,
// против настоящего бакета. Те же проверки идут и для папки на диске: у двух хранилищ один договор.

let s3: TestS3;
let workDir: string;

beforeAll(async () => {
  s3 = await createTestS3();
  workDir = await mkdtemp(path.join(tmpdir(), "ykc-s3-"));
});

afterAll(async () => {
  await s3?.cleanup();
  await rm(workDir, { recursive: true, force: true });
});

const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const keyOf = (ext = "mp4") => fileKey(crypto.randomUUID(), "video", crypto.randomUUID(), ext);

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

async function opened(storage: FileStorage, key: string, range?: Parameters<FileStorage["open"]>[1]) {
  const file = await storage.open(key, range);
  if (!file || "unsatisfiable" in file) throw new Error("файл не открылся");
  return { ...file, data: await readAll((file as OpenedFile).body) };
}

const storages: [string, () => FileStorage][] = [
  ["диск", () => createDiskStorage(path.join(workDir, "disk"))],
  ["S3", () => createS3Storage(s3.settings)],
];

describe.each(storages)("хранилище файлов: %s", (_name, create) => {
  let storage: FileStorage;
  beforeAll(() => {
    storage = create();
  });

  it("записанное читается целиком, размер и тип — по ключу", async () => {
    const key = keyOf();
    await storage.put(key, body, "video/mp4");
    expect(await storage.get(key)).toEqual({ data: body, mime: "video/mp4" });
    expect(await storage.stat(key)).toEqual({ size: 1000, mime: "video/mp4" });
    const whole = await opened(storage, key);
    expect(whole).toMatchObject({ size: 1000, mime: "video/mp4" });
    expect(whole.range).toBeUndefined();
    expect(whole.data.equals(body)).toBe(true);
  });

  it("диапазоны: начало, открытый, хвост, конец дальше файла", async () => {
    const key = keyOf();
    await storage.put(key, body, "video/mp4");
    const cases = [
      [{ start: 0, end: 99 }, 0, 99],
      [{ start: 100 }, 100, 999],
      [{ suffix: 50 }, 950, 999],
      [{ suffix: 5000 }, 0, 999],
      [{ start: 900, end: 5000 }, 900, 999],
    ] as const;
    for (const [range, start, end] of cases) {
      const part = await opened(storage, key, range);
      expect(part.range, JSON.stringify(range)).toEqual({ start, end });
      expect(part.size).toBe(1000);
      expect(part.data.equals(body.subarray(start, end + 1)), JSON.stringify(range)).toBe(true);
    }
  });

  it("диапазон за концом файла — unsatisfiable с размером", async () => {
    const key = keyOf();
    await storage.put(key, body, "video/mp4");
    for (const range of [{ start: 1000 }, { start: 5000, end: 6000 }, { suffix: 0 }]) {
      expect(await storage.open(key, range), JSON.stringify(range)).toEqual({ unsatisfiable: true, size: 1000 });
    }
  });

  it("нет файла — null везде, удаление отсутствующего не ошибка", async () => {
    const key = keyOf();
    expect(await storage.get(key)).toBeNull();
    expect(await storage.stat(key)).toBeNull();
    expect(await storage.open(key)).toBeNull();
    expect(await storage.open(key, { start: 0, end: 9 })).toBeNull();
    await storage.delete(key);
  });

  it("удаление убирает файл", async () => {
    const key = keyOf("webp");
    await storage.put(key, body, "image/webp");
    await storage.delete(key);
    expect(await storage.get(key)).toBeNull();
  });

  it("putFile кладёт большой файл частями и забирает исходник", async () => {
    // 20 МБ — больше части загрузки (8 МБ): у S3 идёт загрузка по частям.
    const big = Buffer.alloc(20 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) % 256;
    const source = path.join(workDir, `${crypto.randomUUID()}.mp4`);
    await writeFile(source, big);
    const key = keyOf();
    await storage.putFile(key, source, "video/mp4");
    await expect(stat(source)).rejects.toThrow();
    expect((await storage.stat(key))?.size).toBe(big.length);
    const tail = await opened(storage, key, { start: big.length - 10_000 });
    expect(tail.data.equals(big.subarray(big.length - 10_000))).toBe(true);
  });

  it("брошенное на середине чтение не держит поток: отмена завершается", async () => {
    const key = keyOf();
    await storage.put(key, Buffer.alloc(3 * 1024 * 1024, 1), "video/mp4");
    const file = await storage.open(key);
    if (!file || "unsatisfiable" in file) throw new Error("файл не открылся");
    const reader = file.body.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
  });
});

describe("GET /files/<key> из бакета", () => {
  let app: ReturnType<typeof createTestApp>["app"];
  let config: ReturnType<typeof testConfig>;

  beforeAll(() => {
    const base = testConfig();
    config = testConfig({ files: { ...base.files, s3: s3.settings } });
    ({ app } = createTestApp(undefined as never, { config }));
  });

  it("при настройках S3 файлы пишутся в бакет, а не на диск", async () => {
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: await tinyPng() });
    expect(await createS3Storage(s3.settings).stat(saved.thumbKey)).toMatchObject({ mime: "image/webp" });
    await expect(stat(path.join(config.files.dir, saved.thumbKey))).rejects.toThrow();
    expect(storageFor(config)).toBe(storageFor(config));
  });

  it("картинка по подписанной ссылке: 200, тип, Cache-Control: private, no-store", async () => {
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: await tinyPng() });
    const response = await app.request(signedUrl(config, saved.thumbKey));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await response.arrayBuffer()).byteLength).toBe(Number(response.headers.get("content-length")));
  });

  it("видео с Range: 206 и нужные байты, хвост, 416, непонятный Range — целиком", async () => {
    const key = keyOf();
    await saveFile(config, key, body, "video/mp4");
    const url = signedUrl(config, key);
    const withRange = (range: string) => app.request(url, { headers: { Range: range } });

    const head = await withRange("bytes=0-99");
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(head.headers.get("content-length")).toBe("100");
    expect(Buffer.from(await head.arrayBuffer()).equals(body.subarray(0, 100))).toBe(true);

    const tail = await withRange("bytes=-50");
    expect(tail.headers.get("content-range")).toBe("bytes 950-999/1000");
    expect(Buffer.from(await tail.arrayBuffer()).equals(body.subarray(950))).toBe(true);

    for (const range of ["bytes=1000-", "bytes=-0"]) {
      const response = await withRange(range);
      expect(response.status, range).toBe(416);
      expect(response.headers.get("content-range"), range).toBe("bytes */1000");
    }

    for (const range of ["items=0-1", "bytes=0-1,5-6", "bytes=50-10"]) {
      const response = await withRange(range);
      expect(response.status, range).toBe(200);
      expect((await response.arrayBuffer()).byteLength, range).toBe(1000);
    }
  });

  it("нет файла в бакете — 404", async () => {
    expect((await app.request(signedUrl(config, keyOf()))).status).toBe(404);
  });
});

describe("бакет и прежняя папка на диске", () => {
  it("файл, которого ещё нет в бакете, отдаётся с диска; удаление убирает из обоих мест", async () => {
    const dir = path.join(workDir, "fallback");
    const base = testConfig();
    const config = testConfig({ files: { ...base.files, dir, s3: s3.settings } });
    const { app } = createTestApp(undefined as never, { config });
    const key = keyOf();
    await mkdir(path.dirname(path.join(dir, key)), { recursive: true });
    await writeFile(path.join(dir, key), body);

    const response = await app.request(signedUrl(config, key), { headers: { Range: "bytes=10-19" } });
    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer()).equals(body.subarray(10, 20))).toBe(true);
    expect((await storageFor(config).get(key))?.data.equals(body)).toBe(true);

    await storageFor(config).delete(key);
    await expect(stat(path.join(dir, key))).rejects.toThrow();
    expect((await app.request(signedUrl(config, key))).status).toBe(404);
  });
});

describe("перенос папки в бакет", () => {
  it("сверка ничего не пишет; перенос кладёт недостающее, повтор — только изменившееся; рабочие файлы не трогает", async () => {
    const dir = path.join(workDir, "copy");
    const prefix = `${s3.settings.prefix}copy/`;
    const client = createS3Client(s3.settings);
    const put = async (key: string, data: Buffer) => {
      await mkdir(path.dirname(path.join(dir, key)), { recursive: true });
      await writeFile(path.join(dir, key), data);
    };
    const thumb = fileKey(crypto.randomUUID(), "thumb", crypto.randomUUID(), "webp");
    const attachment = `misc/${crypto.randomUUID()}.bin`;
    await put(thumb, body);
    await put(attachment, Buffer.from([1, 2, 3]));
    await put(`.tmp/${crypto.randomUUID()}/source`, body);
    await put(`${thumb}.${crypto.randomUUID()}.tmp`, body);
    const run = (write: boolean) => copyFilesToS3({ dir, client, bucket: s3.settings.bucket, prefix, write });

    const check = await run(false);
    expect(check).toMatchObject({ local: { files: 2, bytes: 1003 }, alreadyThere: 0, uploaded: { files: 0 } });
    expect(check.missing.sort()).toEqual([attachment, thumb].sort());
    expect((await listS3Objects(client, s3.settings.bucket, prefix)).size).toBe(0);

    const copied = await run(true);
    expect(copied).toMatchObject({ uploaded: { files: 2, bytes: 1003 }, missing: [], sizeMismatch: [], failed: [] });
    const inBucket = await listS3Objects(client, s3.settings.bucket, prefix);
    expect(Object.fromEntries(inBucket)).toEqual({ [prefix + thumb]: 1000, [prefix + attachment]: 3 });
    expect((await createS3Storage({ ...s3.settings, prefix }).stat(thumb))?.mime).toBe("image/webp");

    expect(await run(true)).toMatchObject({ alreadyThere: 2, uploaded: { files: 0 }, missing: [] });

    await put(attachment, Buffer.from([1, 2, 3, 4]));
    const again = await run(false);
    expect(again.sizeMismatch).toEqual([attachment]);
    expect(await run(true)).toMatchObject({ uploaded: { files: 1, bytes: 4 }, missing: [], sizeMismatch: [] });
    client.destroy();
  });
});

async function tinyPng() {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 64, height: 48, channels: 3, background: "#c84" } }).png().toBuffer();
}
