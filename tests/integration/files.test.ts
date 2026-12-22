import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { saveFile, saveResultImage, signedUrl } from "@server/files";
import { createDiskStorage } from "@server/files/disk";
import { fileKey, signFileUrl } from "@server/files/storage";
import { createTestApp } from "../helpers/app";

// Модулю files база не нужна: только папка и подпись ссылок.
const { app, deps } = createTestApp(undefined as never);
const config = deps.config;

const bigImage = () =>
  sharp({ create: { width: 2400, height: 1800, channels: 3, background: { r: 200, g: 80, b: 40 } } })
    .png()
    .toBuffer();

async function saveOne() {
  const userId = crypto.randomUUID();
  const resultId = crypto.randomUUID();
  const saved = await saveResultImage(config, { userId, resultId, data: await bigImage() });
  return { userId, resultId, saved };
}

describe("сохранение результата", () => {
  it("оригинал PNG как пришёл, превью 1600 px, средний 960 px и миниатюра 480 px в WEBP, thumbhash", async () => {
    const { userId, resultId, saved } = await saveOne();
    expect(saved.originalKey).toBe(`u/${userId}/original/${resultId}.png`);
    expect(saved.previewKey).toBe(`u/${userId}/preview/${resultId}.webp`);
    expect(saved.thumbKey).toBe(`u/${userId}/thumb/${resultId}.webp`);
    expect(saved.middleKey).toBe(`u/${userId}/middle/${resultId}.webp`);
    expect(saved).toMatchObject({ mime: "image/png", width: 2400, height: 1800 });
    expect(saved.thumbhash).toMatch(/^[A-Za-z0-9+/=]{10,}$/);

    const file = (key: string) => path.join(config.files.dir, key);
    const original = await sharp(file(saved.originalKey)).metadata();
    expect(original).toMatchObject({ format: "png", width: 2400, height: 1800 });
    expect(saved.bytes).toBe((await stat(file(saved.originalKey))).size);
    expect(await sharp(file(saved.previewKey)).metadata()).toMatchObject({ format: "webp", width: 1600, height: 1200 });
    expect(await sharp(file(saved.middleKey)).metadata()).toMatchObject({ format: "webp", width: 960, height: 720 });
    expect(await sharp(file(saved.thumbKey)).metadata()).toMatchObject({ format: "webp", width: 480, height: 360 });
  });

  it("вертикальная 9:16: средний вписан в рамку 960×1280 — 720×1280", async () => {
    const userId = crypto.randomUUID();
    const resultId = crypto.randomUUID();
    const data = await sharp({ create: { width: 1080, height: 1920, channels: 3, background: "#4a8" } }).png().toBuffer();
    const saved = await saveResultImage(config, { userId, resultId, data });
    const file = (key: string) => path.join(config.files.dir, key);
    expect(await sharp(file(saved.middleKey)).metadata()).toMatchObject({ width: 720, height: 1280 });
    expect(await sharp(file(saved.previewKey)).metadata()).toMatchObject({ width: 900, height: 1600 });
  });

  it("WEBP от провайдера хранится как пришёл", async () => {
    const webp = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#888" } }).webp().toBuffer();
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: webp });
    expect(saved.originalKey).toMatch(/\.webp$/);
    expect(saved.mime).toBe("image/webp");
  });

  it("маленькая картинка не растягивается", async () => {
    const small = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#888" } }).webp().toBuffer();
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: small });
    expect(await sharp(path.join(config.files.dir, saved.thumbKey)).metadata()).toMatchObject({ width: 64, height: 64 });
  });

  it("JPEG с EXIF-ориентацией 6 (90°): original, preview, middle, thumb и width/height совпадают после поворота", async () => {
    const rotatedJpeg = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#c44" } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: rotatedJpeg });
    expect(saved.width).toBe(100);
    expect(saved.height).toBe(200);
    const file = (key: string) => path.join(config.files.dir, key);
    const origMeta = await sharp(file(saved.originalKey)).metadata();
    expect(origMeta.width).toBe(100);
    expect(origMeta.height).toBe(200);
    expect(origMeta.orientation ?? 1).toBe(1);
    expect(await sharp(file(saved.previewKey)).metadata()).toMatchObject({ width: 100, height: 200 });
    expect(await sharp(file(saved.middleKey)).metadata()).toMatchObject({ width: 100, height: 200 });
    expect(await sharp(file(saved.thumbKey)).metadata()).toMatchObject({ width: 100, height: 200 });
  });
});

describe("прозрачный фон («Без фона»)", () => {
  it("оригинал PNG, превью и миниатюра сохраняют прозрачность — фон не заливается", async () => {
    // Половина картинки прозрачная, половина — красная.
    const half = await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: { create: { width: 100, height: 100, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 1 } } }, left: 100, top: 0 }])
      .png()
      .toBuffer();
    const saved = await saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data: half });
    const file = (key: string) => path.join(config.files.dir, key);
    expect(saved.mime).toBe("image/png");
    for (const key of [saved.originalKey, saved.previewKey, saved.thumbKey]) {
      expect((await sharp(file(key)).metadata()).hasAlpha, key).toBe(true);
      const { data } = await sharp(file(key)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(data[3], `${key}: прозрачный угол`).toBe(0);
    }
  });
});

describe("SVG и GIF от GPT Image 2.6", () => {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200" viewBox="0 0 300 200" onload="alert(1)">` +
      `<script>alert(2)</script><rect width="300" height="200" fill="#c84"/></svg>`,
  );
  const frame = (background: string) => sharp({ create: { width: 40, height: 30, channels: 3, background } }).png().toBuffer();
  const animatedGif = async () => sharp([await frame("#c84"), await frame("#48c")], { join: { animated: true } }).gif().toBuffer();
  const save = (data: Buffer) => saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data });
  const file = (key: string) => path.join(config.files.dir, key);

  it("SVG хранится как пришёл, превью и миниатюра — картинки WEBP", async () => {
    const saved = await save(svg);
    expect(saved.originalKey).toMatch(/\.svg$/);
    expect(saved).toMatchObject({ mime: "image/svg+xml", width: 300, height: 200, bytes: svg.length });
    expect(await readFile(file(saved.originalKey))).toEqual(svg);
    expect(await sharp(file(saved.thumbKey)).metadata()).toMatchObject({ format: "webp", width: 300, height: 200 });
  });

  it("GIF хранится как пришёл; превью и миниатюра двигаются; размер — одного кадра", async () => {
    const saved = await save(await animatedGif());
    expect(saved.originalKey).toMatch(/\.gif$/);
    expect(saved).toMatchObject({ mime: "image/gif", width: 40, height: 30 });
    for (const key of [saved.previewKey, saved.thumbKey]) {
      expect(await sharp(file(key), { animated: true }).metadata()).toMatchObject({ format: "webp", pages: 2, width: 40, pageHeight: 30 });
    }
  });

  it("SVG с нашего домена ничего не выполняет: строгий CSP с sandbox и nosniff", async () => {
    const saved = await save(svg);
    const response = await app.request(signedUrl(config, saved.originalKey));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/\bsandbox\b/);
    expect(csp).not.toMatch(/script-src|allow-scripts/);
    // Видео и картинки так не ограничиваются: плеер Safari открывает ролик как отдельную страницу.
    const png = await saveOne();
    expect((await app.request(signedUrl(config, png.saved.originalKey))).headers.get("content-security-policy")).toBeNull();
  });
});

describe("SVG по частям от Nano Banana 3", () => {
  // Сложную сцену модель отдаёт группами <g id="layer-…">, внутри — картинки data:image/png (живые пробы 09.12.2026).
  const layered = async () => {
    const layer = await sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 1 } } }).png().toBuffer();
    return Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">` +
        `<g id="layer-background"><rect width="200" height="100" fill="#ffffff"/></g>` +
        `<g id="layer-subject"><image href="data:image/png;base64,${layer.toString("base64")}" x="0" y="0" width="100" height="100"/></g>` +
        `<g id="layer-outside"><image href="https://example.com/spy.png" x="100" y="0" width="100" height="100"/></g>` +
        `<script>alert(1)</script></svg>`,
    );
  };
  const save = (data: Buffer) => saveResultImage(config, { userId: crypto.randomUUID(), resultId: crypto.randomUUID(), data });

  it("превью рисует слои-картинки изнутри файла, а внешние ссылки не загружает", async () => {
    const data = await layered();
    const saved = await save(data);
    expect(saved).toMatchObject({ mime: "image/svg+xml", width: 200, height: 100, bytes: data.length });
    const { data: pixels, info } = await sharp(path.join(config.files.dir, saved.previewKey)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => [...pixels.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    const [r, g] = at(Math.round(info.width * 0.25), Math.round(info.height / 2));
    expect(r).toBeGreaterThan(180);
    expect(g).toBeLessThan(80);
    expect(at(Math.round(info.width * 0.75), Math.round(info.height / 2))).toEqual([255, 255, 255]);
  });

  it("открытый с нашего домена — слои из файла видны (img-src data:), скриптов и внешних загрузок нет", async () => {
    const saved = await save(await layered());
    const csp = (await app.request(signedUrl(config, saved.originalKey))).headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/img-src data:/);
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/\bsandbox\b/);
  });
});

describe("GET /files/<key>", () => {
  it("подписанная ссылка отдаёт файл, кэшируемый навсегда", async () => {
    const { saved } = await saveOne();
    const url = signedUrl(config, saved.thumbKey);
    expect(url).toMatch(/^\/files\/u\/.+\?exp=\d+&sig=[\w-]+$/);
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("ссылка одна и та же в течение дня: браузер берёт картинку из кэша", async () => {
    const { saved } = await saveOne();
    const morning = new Date("2026-10-31T08:00:00Z");
    const evening = new Date("2026-10-31T20:00:00Z");
    expect(signedUrl(config, saved.thumbKey, morning)).toBe(signedUrl(config, saved.thumbKey, evening));
  });

  it("поддельная, чужая или просроченная подпись → 404", async () => {
    const { saved } = await saveOne();
    const good = signedUrl(config, saved.thumbKey);
    const forged = good.replace(/sig=[\w-]+/, "sig=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect((await app.request(forged)).status).toBe(404);

    const other = signedUrl(config, saved.previewKey);
    const swapped = `/files/${saved.thumbKey}?${other.split("?")[1]}`;
    expect((await app.request(swapped)).status).toBe(404);

    const past = Math.floor(Date.now() / 1000) - 60;
    const expired = signFileUrl(config.files.urlSecret, saved.thumbKey, past);
    expect((await app.request(expired)).status).toBe(404);

    expect((await app.request(`/files/${saved.thumbKey}`)).status).toBe(404);
  });

  it("выход из папки через .. невозможен", async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const url = signFileUrl(config.files.urlSecret, "u/../../package.json", exp);
    expect((await app.request(url)).status).toBe(404);
  });

  it("испорченная %-последовательность в адресе → 404, а не 500", async () => {
    expect((await app.request("/files/u/%E0%A4%A?exp=1&sig=x")).status).toBe(404);
  });
});

describe("GET /files/<key> с Range (видео)", () => {
  const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

  async function saveVideoBytes() {
    const key = fileKey(crypto.randomUUID(), "video", crypto.randomUUID(), "mp4");
    await saveFile(config, key, body, "video/mp4");
    return { key, url: signedUrl(config, key) };
  }
  const withRange = (url: string, range: string) => app.request(url, { headers: { Range: range } });

  it("без Range — 200 целиком, Accept-Ranges и тип видео", async () => {
    const { url } = await saveVideoBytes();
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-length")).toBe("1000");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it("bytes=0-99 → 206, Content-Range и ровно 100 байт", async () => {
    const { url } = await saveVideoBytes();
    const response = await withRange(url, "bytes=0-99");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(response.headers.get("content-length")).toBe("100");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-type")).toBe("video/mp4");
    const got = Buffer.from(await response.arrayBuffer());
    expect(got.length).toBe(100);
    expect(got.equals(body.subarray(0, 100))).toBe(true);
  });

  it("открытый диапазон bytes=100- идёт до конца файла", async () => {
    const { url } = await saveVideoBytes();
    const response = await withRange(url, "bytes=100-");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 100-999/1000");
    expect(Buffer.from(await response.arrayBuffer()).equals(body.subarray(100))).toBe(true);
  });

  it("хвост bytes=-50 (так Safari ищет moov) и конец дальше файла обрезается", async () => {
    const { url } = await saveVideoBytes();
    const tail = await withRange(url, "bytes=-50");
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 950-999/1000");
    expect(Buffer.from(await tail.arrayBuffer()).equals(body.subarray(950))).toBe(true);

    const clamped = await withRange(url, "bytes=900-5000");
    expect(clamped.status).toBe(206);
    expect(clamped.headers.get("content-range")).toBe("bytes 900-999/1000");
  });

  it("диапазон вне файла → 416 с размером файла", async () => {
    const { url } = await saveVideoBytes();
    for (const range of ["bytes=1000-", "bytes=5000-6000", "bytes=-0"]) {
      const response = await withRange(url, range);
      expect(response.status, range).toBe(416);
      expect(response.headers.get("content-range"), range).toBe("bytes */1000");
    }
  });

  it("непонятный серверу Range (другие единицы, несколько диапазонов, конец раньше начала) — как без Range", async () => {
    const { url } = await saveVideoBytes();
    for (const range of ["items=0-1", "bytes=0-1,5-6", "bytes=50-10", "bytes=-"]) {
      const response = await withRange(url, range);
      expect(response.status, range).toBe(200);
      expect((await response.arrayBuffer()).byteLength, range).toBe(1000);
    }
  });

  it("Range без подписи по-прежнему 404, а картинка отдаётся как image/png", async () => {
    const { key } = await saveVideoBytes();
    expect((await app.request(`/files/${key}`, { headers: { Range: "bytes=0-9" } })).status).toBe(404);

    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123" } }).png().toBuffer();
    const pngKey = fileKey(crypto.randomUUID(), "frame", crypto.randomUUID(), "png");
    await saveFile(config, pngKey, png, "image/png");
    const response = await app.request(signedUrl(config, pngKey));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
  });
});

describe("createDiskStorage: уборка .tmp при сбое записи", () => {
  it("при сбое rename временный .tmp файл удаляется и не остаётся на диске", async () => {
    const dir = path.join(config.files.dir, `disk-tmp-${crypto.randomUUID()}`);
    const storage = createDiskStorage(dir);
    // Создаём каталог на месте целевого ключа: writeFile во временный файл пройдёт, а rename на каталог упадёт (EISDIR/ENOTEMPTY).
    await mkdir(path.join(dir, "u", "target.png"), { recursive: true });
    await expect(storage.put("u/target.png", Buffer.from("data"), "image/png")).rejects.toThrow();
    const entries = await readdir(path.join(dir, "u"));
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
