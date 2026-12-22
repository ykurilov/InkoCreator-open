import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearVideoWorkFolder, storeReferenceAudio, storeReferenceVideo, storeVideo, VIDEO_WORK_STALE_MS, videoFrames } from "@server/files";
import { testConfig } from "../helpers/app";

const run = promisify(execFile);

const TINY = path.resolve("tests/fixtures/video/tiny.mp4");
const toDataUri = (bytes: Buffer) => `data:video/mp4;base64,${bytes.toString("base64")}`;

let scratch: string;
let tinyUri: string;
/** 1920×1080, 1 с красного и 1 с синего, без звука: первый и последний кадр отличаются цветом. */
let redBlueBytes: Buffer;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "ykc-video-test-"));
  tinyUri = toDataUri(await readFile(TINY));
  const file = path.join(scratch, "red-blue.mp4");
  await run("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=red:s=1920x1080:d=1:r=25",
    "-f", "lavfi", "-i", "color=c=blue:s=1920x1080:d=1:r=25",
    "-filter_complex", "concat=n=2:v=1:a=0",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    file,
  ]);
  redBlueBytes = await readFile(file);
});

afterAll(() => rm(scratch, { recursive: true, force: true }));

/** Свежая папка файлов на каждый тест: по ней видно, что осталось на диске. */
async function freshConfig(overrides: Partial<ReturnType<typeof testConfig>> = {}) {
  const dir = await mkdtemp(path.join(scratch, "files-"));
  const base = testConfig();
  return testConfig({ files: { ...base.files, dir }, ...overrides });
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

const ids = () => ({ userId: crypto.randomUUID(), resultId: crypto.randomUUID() });

async function probe(file: string) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file]);
  return JSON.parse(stdout) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[];
    format: { duration: string };
  };
}

/** Порядок блоков верхнего уровня mp4: `moov` перед `mdat` — быстрый старт. */
function topLevelBoxes(bytes: Buffer): string[] {
  const types: string[] = [];
  for (let pos = 0; pos + 8 <= bytes.length; ) {
    let size = bytes.readUInt32BE(pos);
    types.push(bytes.toString("latin1", pos + 4, pos + 8));
    if (size === 1) size = Number(bytes.readBigUInt64BE(pos + 8));
    if (size < 8) break;
    pos += size;
  }
  return types;
}

const keyPath = (config: ReturnType<typeof testConfig>, key: string) => path.join(config.files.dir, key);

describe("storeVideo: сохранение видео", () => {
  it("исходник без быстрого старта: moov в конце (проверка образца)", async () => {
    const boxes = topLevelBoxes(await readFile(TINY));
    expect(boxes.indexOf("moov")).toBeGreaterThan(boxes.indexOf("mdat"));
  });

  it("оригинал с moov перед mdat, длительность и звук из файла, ключи по видам", async () => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    const stored = await storeVideo(config, { userId, resultId, source: tinyUri });

    // Ключи одной попытки: общий свой номер, не номер результата (у другой попытки приёма — другой).
    const attempt = stored.originalKey.match(/^u\/[^/]+\/video\/([0-9a-f-]{36})\.mp4$/)?.[1];
    expect(attempt).toBeDefined();
    expect(attempt).not.toBe(resultId);
    expect(stored.originalKey).toBe(`u/${userId}/video/${attempt}.mp4`);
    expect(stored.clipKey).toBe(`u/${userId}/clip/${attempt}.mp4`);
    expect(stored.lastFrameKey).toBe(`u/${userId}/frame/${attempt}.png`);
    expect(stored.previewKey).toBe(`u/${userId}/preview/${attempt}.webp`);
    expect(stored.thumbKey).toBe(`u/${userId}/thumb/${attempt}.webp`);
    expect(stored).toMatchObject({ mime: "video/mp4", width: 320, height: 180, hasAudio: true });
    expect(stored.durationMs).toBeGreaterThanOrEqual(1900);
    expect(stored.durationMs).toBeLessThanOrEqual(2200);

    const original = await readFile(keyPath(config, stored.originalKey));
    expect(stored.bytes).toBe(original.length);
    const boxes = topLevelBoxes(original);
    expect(boxes.indexOf("moov")).toBeGreaterThanOrEqual(0);
    expect(boxes.indexOf("moov")).toBeLessThan(boxes.indexOf("mdat"));
    // Перепаковка без перекодирования: те же дорожки.
    const streams = (await probe(keyPath(config, stored.originalKey))).streams.map((s) => s.codec_name).sort();
    expect(streams).toEqual(["aac", "h264"]);
  });

  it("клип для наведения: без звука, ширина не больше 480", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: toDataUri(redBlueBytes) });
    const clip = await probe(keyPath(config, stored.clipKey));
    expect(clip.streams.filter((s) => s.codec_type === "audio")).toHaveLength(0);
    const video = clip.streams.find((s) => s.codec_type === "video")!;
    expect(video).toMatchObject({ codec_name: "h264", width: 480, height: 270 });
    const boxes = topLevelBoxes(await readFile(keyPath(config, stored.clipKey)));
    expect(boxes.indexOf("moov")).toBeLessThan(boxes.indexOf("mdat"));
  });

  it("маленькое видео в клипе не растягивается", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: tinyUri });
    const video = (await probe(keyPath(config, stored.clipKey))).streams.find((s) => s.codec_type === "video")!;
    expect(video.width).toBe(320);
  });

  it("превью 1600 и 480 px — первый кадр, thumbhash с него же; размеры из файла, звука нет", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: toDataUri(redBlueBytes) });
    expect(stored).toMatchObject({ width: 1920, height: 1080, hasAudio: false });
    expect(stored.thumbhash).toMatch(/^[A-Za-z0-9+/=]{10,}$/);

    const preview = sharp(keyPath(config, stored.previewKey));
    expect(await preview.metadata()).toMatchObject({ format: "webp", width: 1600, height: 900 });
    expect(await sharp(keyPath(config, stored.thumbKey)).metadata()).toMatchObject({ format: "webp", width: 480, height: 270 });

    const { channels } = await sharp(keyPath(config, stored.previewKey)).stats();
    const [r, , b] = channels.map((channel) => channel.mean);
    expect(r!).toBeGreaterThan(150); // красный
    expect(b!).toBeLessThan(100);
  });

  it("последний кадр — PNG в размере видео и действительно последний", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: toDataUri(redBlueBytes) });
    const frame = sharp(keyPath(config, stored.lastFrameKey));
    expect(await frame.metadata()).toMatchObject({ format: "png", width: 1920, height: 1080 });
    const { channels } = await sharp(keyPath(config, stored.lastFrameKey)).stats();
    const [r, , b] = channels.map((channel) => channel.mean);
    expect(b!).toBeGreaterThan(150); // синий
    expect(r!).toBeLessThan(100);
  });

  it("скачивает по https с адреса runware.ai потоком и не следует перенаправлениям", async () => {
    const config = await freshConfig();
    const bytes = await readFile(TINY);
    const calls: { url: string; redirect: RequestRedirect | undefined }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      const half = Math.floor(bytes.length / 2);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, half));
          controller.enqueue(bytes.subarray(half));
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    };
    const stored = await storeVideo(config, { ...ids(), source: "https://vm.runware.ai/video/abc.mp4" }, { fetch: fakeFetch });
    expect(stored.durationMs).toBeGreaterThan(1000);
    expect(calls).toEqual([{ url: "https://vm.runware.ai/video/abc.mp4", redirect: "error" }]);
  });
});

describe("videoFrames: кадры ролика для просмотра агентом", () => {
  const colorOf = async (data: Buffer) => {
    const [r, , b] = (await sharp(data).stats()).channels.map((channel) => channel.mean);
    return r! > 150 && b! < 100 ? "red" : b! > 150 && r! < 100 ? "blue" : "other";
  };

  it("кадры по всей длине клипа: от начала до конца, с отметками времени, WEBP не шире клипа", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: toDataUri(redBlueBytes) });
    const frames = await videoFrames(config, stored.clipKey);
    // 2 с ролика — 4 кадра: меньше не бывает.
    expect(frames.map((frame) => frame.atMs)).toEqual([0, 583, 1167, 1750]);
    expect(await Promise.all(frames.map((frame) => colorOf(frame.data)))).toEqual(["red", "red", "blue", "blue"]);
    expect(await sharp(frames[0]!.data).metadata()).toMatchObject({ format: "webp", width: 480 });
    expect(frames[0]!.mime).toBe("image/webp");
  });

  it("длинный ролик — не больше 8 кадров; повторный просмотр берёт кадры из памяти", async () => {
    const config = await freshConfig();
    const stored = await storeVideo(config, { ...ids(), source: toDataUri(await readFile(path.resolve("tests/fixtures/video/edge-30s.mp4"))) });
    const first = await videoFrames(config, stored.clipKey);
    expect(first).toHaveLength(8);
    expect(first.at(-1)!.atMs).toBeGreaterThan(29_000);
    expect(await videoFrames(config, stored.clipKey)).toBe(first);
  });

  it("файла нет или это не видео — пустой список, без ошибки", async () => {
    const config = await freshConfig();
    expect(await videoFrames(config, `u/${crypto.randomUUID()}/clip/${crypto.randomUUID()}.mp4`)).toEqual([]);
  });
});

describe("storeVideo: ошибки не оставляют мусора", () => {
  async function expectClean(config: ReturnType<typeof testConfig>, userId: string) {
    // Ни временных файлов, ни частично записанных результатов.
    expect(await filesUnder(config.files.dir)).toEqual([]);
    await expect(stat(path.join(config.files.dir, "u", userId))).rejects.toThrow();
  }

  it("файл больше VIDEO_MAX_BYTES (data:) → ошибка", async () => {
    const config = await freshConfig({ videoMaxBytes: 10_000 });
    const { userId, resultId } = ids();
    await expect(storeVideo(config, { userId, resultId, source: tinyUri })).rejects.toThrow(/больше предела/);
    await expectClean(config, userId);
  });

  it("поток без Content-Length, выросший за предел, обрывается", async () => {
    const config = await freshConfig({ videoMaxBytes: 50_000 });
    const { userId, resultId } = ids();
    let pulled = 0;
    const endless: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 20_000;
            controller.enqueue(new Uint8Array(20_000));
          },
        }),
        { status: 200 },
      );
    await expect(storeVideo(config, { userId, resultId, source: "https://vm.runware.ai/v.mp4" }, { fetch: endless })).rejects.toThrow(/больше предела/);
    expect(pulled).toBeLessThan(500_000);
    await expectClean(config, userId);
  });

  it("заявленный Content-Length больше предела → ошибка, тело не читается", async () => {
    const config = await freshConfig({ videoMaxBytes: 50_000 });
    const { userId, resultId } = ids();
    const big: typeof fetch = async () => new Response("x", { status: 200, headers: { "content-length": "999999" } });
    await expect(storeVideo(config, { userId, resultId, source: "https://vm.runware.ai/v.mp4" }, { fetch: big })).rejects.toThrow(/больше предела/);
    await expectClean(config, userId);
  });

  it.each([
    "http://vm.runware.ai/v.mp4",
    "https://example.com/v.mp4",
    "https://runware.ai.evil.example/v.mp4",
    "https://notrunware.ai/v.mp4",
    "file:///etc/passwd",
    "не адрес",
  ])("адрес не https://*.runware.ai (%s) → ошибка без обращения к сети", async (source) => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    let called = false;
    const spy: typeof fetch = async () => {
      called = true;
      return new Response("x");
    };
    await expect(storeVideo(config, { userId, resultId, source }, { fetch: spy })).rejects.toThrow(/адрес/);
    expect(called).toBe(false);
    await expectClean(config, userId);
  });

  it("ответ сервера не 200 → ошибка", async () => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    const gone: typeof fetch = async () => new Response("нет", { status: 404 });
    await expect(storeVideo(config, { userId, resultId, source: "https://vm.runware.ai/v.mp4" }, { fetch: gone })).rejects.toThrow(/HTTP 404/);
    await expectClean(config, userId);
  });

  it("битый файл → ошибка", async () => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    const garbage = toDataUri(Buffer.from("это не видео, а просто текст".repeat(50)));
    await expect(storeVideo(config, { userId, resultId, source: garbage })).rejects.toThrow(/не видео/);
    await expectClean(config, userId);
  });

  it("обрезанный файл → ошибка", async () => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    const bytes = await readFile(TINY);
    const cut = toDataUri(bytes.subarray(0, Math.floor(bytes.length / 3)));
    await expect(storeVideo(config, { userId, resultId, source: cut })).rejects.toThrow();
    await expectClean(config, userId);
  });
});

describe("clearVideoWorkFolder: очистка при старте", () => {
  it("убирает старые остатки упавшей обработки, свежие папки другой копии сервера и сохранённые файлы не трогает", async () => {
    const config = await freshConfig();
    const { userId, resultId } = ids();
    const stored = await storeVideo(config, { userId, resultId, source: tinyUri });
    // Остатки обработки, прерванной падением процесса много часов назад.
    const leftover = path.join(config.files.dir, ".tmp", crypto.randomUUID());
    await mkdir(leftover, { recursive: true });
    await writeFile(path.join(leftover, "source"), "недокачано");
    const longAgo = new Date(Date.now() - VIDEO_WORK_STALE_MS - 60_000);
    await utimes(path.join(leftover, "source"), longAgo, longAgo);
    await utimes(leftover, longAgo, longAgo);
    // Выкладка без простоя: рядом работает другая копия, её обработка идёт прямо сейчас.
    const running = path.join(config.files.dir, ".tmp", crypto.randomUUID());
    await mkdir(running, { recursive: true });
    await writeFile(path.join(running, "source"), "качается");

    await clearVideoWorkFolder(config);

    await expect(stat(leftover)).rejects.toThrow();
    await expect(stat(path.join(running, "source"))).resolves.toBeDefined();
    await expect(stat(keyPath(config, stored.originalKey))).resolves.toBeDefined();
    await expect(stat(keyPath(config, stored.lastFrameKey))).resolves.toBeDefined();
  });

  it("без рабочей папки ничего не делает", async () => {
    const config = await freshConfig();
    await expect(clearVideoWorkFolder(config)).resolves.toBeUndefined();
  });
});

describe("storeVideo: очередь обработки", () => {
  it("одновременно обрабатывается не больше VIDEO_PROCESSING_CONCURRENCY", async () => {
    const config = await freshConfig({ videoProcessingConcurrency: 2 });
    const bytes = await readFile(TINY);
    let active = 0;
    let peak = 0;
    const counting: typeof fetch = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 150));
      active -= 1;
      return new Response(bytes, { status: 200 });
    };
    const jobs = Array.from({ length: 5 }, () =>
      storeVideo(config, { ...ids(), source: "https://vm.runware.ai/v.mp4" }, { fetch: counting }),
    );
    await Promise.all(jobs);
    expect(peak).toBe(2);
  });

  it("упавшая обработка не занимает место в очереди", async () => {
    const config = await freshConfig({ videoProcessingConcurrency: 1 });
    const bad = storeVideo(config, { ...ids(), source: "https://example.com/v.mp4" });
    await expect(bad).rejects.toThrow();
    await expect(storeVideo(config, { ...ids(), source: tinyUri })).resolves.toBeDefined();
  });
});

// Загруженный файл ffmpeg читает только как сам файл: плейлист внутри не открывает ни другие файлы сервера, ни сеть.
describe("референсы: файл пользователя — только сам файл", () => {
  const VOICE = path.resolve("tests/fixtures/audio/edge-20s.mp3");
  const hls = (target: string) => Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20.0,\n${target}\n#EXT-X-ENDLIST\n`);
  const concat = (target: string) => Buffer.from(`ffconcat version 1.0\nfile '${target}'\n`);

  it.each([["HLS", hls], ["concat", concat]])("аудио-плейлист %s на чужой файл — «не звук», ничего не сохранено", async (_name, playlist) => {
    const config = await freshConfig();
    const stored = storeReferenceAudio(config, {
      ...{ userId: crypto.randomUUID(), referenceId: crypto.randomUUID() },
      data: playlist(VOICE),
      maxDurationMs: 20_000,
      overrunMs: 500,
    });
    await expect(stored).rejects.toMatchObject({ code: "not_audio" });
    expect(await filesUnder(config.files.dir)).toEqual([]);
  });

  it.each([["HLS", hls], ["concat", concat]])("видео-плейлист %s на чужой файл — «не видео»", async (_name, playlist) => {
    const config = await freshConfig();
    const stored = storeReferenceVideo(config, {
      ...{ userId: crypto.randomUUID(), referenceId: crypto.randomUUID() },
      data: playlist(TINY),
      maxDurationMs: 15_000,
      maxSide: 1280,
    });
    await expect(stored).rejects.toMatchObject({ code: "not_a_video" });
  });

  it("сетевой адрес вместо файла не открывается", async () => {
    const config = await freshConfig();
    const stored = storeReferenceAudio(config, {
      ...{ userId: crypto.randomUUID(), referenceId: crypto.randomUUID() },
      data: hls("http://127.0.0.1:9/voice.mp3"),
      maxDurationMs: 20_000,
      overrunMs: 500,
    });
    await expect(stored).rejects.toMatchObject({ code: "not_audio" });
  });

  it("обычные MP3, M4A, WAV и MP4 по-прежнему читаются", async () => {
    const config = await freshConfig();
    for (const name of ["voice-3s.m4a", "tone-2s.wav", "edge-20s.mp3"]) {
      const stored = await storeReferenceAudio(config, {
        userId: crypto.randomUUID(),
        referenceId: crypto.randomUUID(),
        data: await readFile(path.resolve("tests/fixtures/audio", name)),
        maxDurationMs: 20_000,
        overrunMs: 500,
      });
      expect(stored.durationMs).toBeGreaterThan(1000);
    }
    const video = await storeReferenceVideo(config, { userId: crypto.randomUUID(), referenceId: crypto.randomUUID(), data: await readFile(TINY), maxDurationMs: 15_000, maxSide: 1280 });
    expect(video.width).toBeGreaterThan(0);
  });
});

describe("файл пользователя и поставщика — только сам файл, без плейлистов и сети", () => {
  const hls = (target: string) => Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20.0,\n${target}\n#EXT-X-ENDLIST\n`);
  const concat = (target: string) => Buffer.from(`ffconcat version 1.0\nfile '${target}'\n`);
  const reference = (config: Awaited<ReturnType<typeof freshConfig>>, data: Buffer) =>
    storeReferenceVideo(config, { userId: crypto.randomUUID(), referenceId: crypto.randomUUID(), data, maxDurationMs: 15_000, maxSide: 1280 });

  it.each([
    ["HLS на чужой файл", hls(TINY)],
    ["concat на чужой файл", concat(TINY)],
    ["HLS на сетевой адрес", hls("http://127.0.0.1:9/clip.mp4")],
  ])("видео-референс: %s — «не видео», ничего не сохранено", async (_name, data) => {
    const config = await freshConfig();
    await expect(reference(config, data)).rejects.toMatchObject({ code: "not_a_video" });
    expect(await filesUnder(config.files.dir)).toEqual([]);
  });

  it("результат поставщика: HLS на чужой файл не сохраняется", async () => {
    const config = await freshConfig();
    await expect(storeVideo(config, { ...ids(), source: toDataUri(hls(TINY)) })).rejects.toBeTruthy();
    expect(await filesUnder(config.files.dir)).toEqual([]);
  });

  it("обычные MP4, MOV и WEBM по-прежнему читаются: и референс, и результат", async () => {
    const config = await freshConfig();
    const mov = path.join(scratch, "tiny.mov");
    const webm = path.join(scratch, "tiny.webm");
    await run("ffmpeg", ["-v", "error", "-y", "-i", TINY, "-c", "copy", mov]);
    await run("ffmpeg", ["-v", "error", "-y", "-i", TINY, "-c:v", "libvpx-vp9", "-an", webm]);
    for (const file of [TINY, mov, webm]) {
      const stored = await reference(config, await readFile(file));
      expect(stored.width, file).toBeGreaterThan(0);
    }
    const result = await storeVideo(config, { ...ids(), source: toDataUri(await readFile(TINY)) });
    expect(result.width).toBeGreaterThan(0);
  });

  it("адрес видео с userinfo (username/password) отклоняется как bad_address без скачивания", async () => {
    const config = await freshConfig();
    let called = false;
    const stubFetch: typeof fetch = async () => {
      called = true;
      return new Response(null, { status: 200 });
    };
    await expect(
      storeVideo(config, { ...ids(), source: "https://user:pass@vm.runware.ai/v.mp4" }, { fetch: stubFetch }),
    ).rejects.toMatchObject({ code: "bad_address" });
    expect(called).toBe(false);
  });
});
