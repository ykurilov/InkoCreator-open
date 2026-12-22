import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "@server/db/ids";
import { generationReferences, generations, keySets, providerMedia, providerTasks, references, results, users } from "@server/db/schema";
import { acceptProviderEvents } from "@server/generation/accept";
import { createGenerationJobs } from "@server/generation/jobs";
import { createFakeProvider } from "@server/providers/fake";
import { fileKey, saveFile, storageFor } from "@server/files";
import { providerMediaOf, sizedForGeneration, videoInputsForGeneration } from "@server/references/resolve";
import { referenceLookupResponseSchema, referenceSchema, uploadedReferencesPageSchema } from "@shared/api/references";
import { createTestApp } from "../helpers/app";
import { jsonRequest, launchBody, videoLaunchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock, createManualTimers } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const MB = 1024 * 1024;

const picture = (width: number, height: number, color: string) =>
  sharp({ create: { width, height, channels: 3, background: color } });

type Session = Awaited<ReturnType<typeof loginAs>>;

async function setup() {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const { app, deps } = createTestApp(db, { clock });
  const me = await loginAs(db, { balance: 100_000 });

  const upload = (data: Buffer | Uint8Array, name: string, type: string, session: Session = me) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(data)], name, { type }));
    return app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  };
  const uploadOk = async (data: Buffer, name = "ref.png", type = "image/png", session: Session = me) => {
    const response = await upload(data, name, type, session);
    expect(response.status).toBe(201);
    return referenceSchema.parse(await response.json());
  };
  const fromResult = (resultId: string, session: Session = me, frame?: "last") =>
    app.request("/api/references/from-result", jsonRequest(session.headers, { resultId, ...(frame ? { frame } : {}) }));
  const launch = async (patch: Parameters<typeof launchBody>[0] = {}, session: Session = me) =>
    app.request("/api/generations", jsonRequest(session.headers, launchBody(patch)));

  /** Готовый результат пользователя: запуск и приём картинки, как от провайдера. */
  async function readyResult(session: Session = me) {
    const created = await (await launch({ count: 1 }, session)).json();
    const [generation] = await db.select().from(generations).where(eq(generations.id, created.generation.id));
    await db.update(generations).set({ status: "running" }).where(eq(generations.id, generation!.id));
    await db.insert(providerTasks).values({
      id: newId(),
      generationId: generation!.id,
      provider: generation!.provider,
      attempt: 1,
      variantIndex: null,
      idempotencyKey: generation!.providerTaskId,
      externalId: generation!.providerTaskId,
      status: "running",
      keySetId: generation!.keySetId,
    });
    const png = await picture(3000, 1500, "#3a6").png().toBuffer();
    await acceptProviderEvents(deps, [
      {
        kind: "image",
        taskId: generation!.providerTaskId,
        imageId: crypto.randomUUID(),
        url: `data:image/png;base64,${png.toString("base64")}`,
        costUsd: 0.01,
      },
    ]);
    const [row] = await db.select().from(results).where(eq(results.generationId, generation!.id));
    expect(row!.status).toBe("ready");
    return row!;
  }

  /** Готовое видео 640×360: последний кадр лежит PNG-файлом своего цвета. Файлы видео заменены картинкой — для этих тестов нужен только последний кадр. */
  async function readyVideo(session: Session = me, color = "#d22") {
    const row = await readyResult(session);
    const lastFrameKey = fileKey(session.user.id, "frame", crypto.randomUUID(), "png");
    await saveFile(deps.config, lastFrameKey, await picture(640, 360, color).png().toBuffer(), "image/png");
    const [video] = await db
      .update(results)
      .set({ kind: "video", width: 640, height: 360, clipKey: row.originalKey, lastFrameKey, durationMs: 5000, hasAudio: true })
      .where(eq(results.id, row.id))
      .returning();
    return video!;
  }

  /** Готовое видео с настоящим mp4 (16 кадров в секунду, как у Wan) — для «видео как референс». */
  async function readyClip(session: Session = me) {
    const video = await readyVideo(session);
    const originalKey = fileKey(session.user.id, "video", crypto.randomUUID(), "mp4");
    await saveFile(deps.config, originalKey, CLIP, "video/mp4");
    const [row] = await db
      .update(results)
      .set({ originalKey, durationMs: 3000, bytes: CLIP.length, mime: "video/mp4" })
      .where(eq(results.id, video.id))
      .returning();
    return row!;
  }

  return { db, app, deps, clock, me, upload, uploadOk, fromResult, launch, readyResult, readyVideo, readyClip };
}

const fixture = (name: string) => readFileSync(new URL(`../fixtures/video/${name}`, import.meta.url));
const CLIP = fixture("clip-640x360-16fps.mp4");

/** Частота кадров и кодек файла — ffprobe. */
function probe(file: string): { fps: number; codec: string; width: number; height: number } {
  const out = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,r_frame_rate,width,height", "-of", "json", file], {
      encoding: "utf8",
    }),
  );
  const stream = out.streams[0];
  const [num, den] = String(stream.r_frame_rate).split("/").map(Number);
  return { fps: num! / den!, codec: stream.codec_name, width: stream.width, height: stream.height };
}

const filePath = (dir: string, key: string) => path.join(dir, key);

describe("POST /api/references", () => {
  it("большой PNG → WEBP с длинной стороной 2048 и миниатюра; строка upload", async () => {
    const t = await setup();
    const ref = await t.uploadOk(await picture(4000, 3000, "#c50").png().toBuffer());
    expect(ref).toMatchObject({ source: "upload", width: 2048, height: 1536 });
    expect(ref.thumbUrl).toMatch(/^\/files\/u\/[^?]+$/);

    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ userId: t.me.user.id, source: "upload", mime: "image/webp", width: 2048, height: 1536 });
    const dir = t.deps.config.files.dir;
    expect(await sharp(filePath(dir, row!.fileKey!)).metadata()).toMatchObject({ format: "webp", width: 2048, height: 1536 });
    const thumb = await sharp(filePath(dir, row!.thumbKey!)).metadata();
    expect(thumb.format).toBe("webp");
    expect(Math.max(thumb.width!, thumb.height!)).toBeLessThanOrEqual(480);

    expect((await t.app.request(ref.thumbUrl!)).status).toBe(404);
    const served = await t.app.request(ref.thumbUrl!, { headers: t.me.headers });
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/webp");
  });

  it("маленькая картинка не растягивается; JPEG, WEBP и AVIF принимаются", async () => {
    const t = await setup();
    const small = await t.uploadOk(await picture(300, 200, "#123").jpeg().toBuffer(), "a.jpg", "image/jpeg");
    expect(small).toMatchObject({ width: 300, height: 200 });
    await t.uploadOk(await picture(128, 128, "#456").webp().toBuffer(), "b.webp", "image/webp");
    await t.uploadOk(await picture(128, 128, "#789").avif().toBuffer(), "c.avif", "image/avif");
  });

  it("короткая сторона меньше 128 px → 422 с понятным текстом, ничего не записано", async () => {
    const t = await setup();
    const response = await t.upload(await picture(300, 100, "#123").png().toBuffer(), "tiny.png", "image/png");
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/слишком маленькая.*100 px.*128 px/);
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
    await t.uploadOk(await picture(128, 400, "#123").png().toBuffer());
  });

  it("короткая сторона меньше 128 px после ужатия до 2048 → 422, ничего не записано", async () => {
    const t = await setup();
    const response = await t.upload(await picture(8000, 256, "#321").png().toBuffer(), "long.png", "image/png");
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/слишком маленькая.*66 px.*128 px/);
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("больше 20 МБ → 413 too_large, ничего не записано", async () => {
    const t = await setup();
    const justOver = await t.upload(Buffer.alloc(20 * MB + 1, 1), "big.png", "image/png");
    expect(justOver.status).toBe(413);
    expect(await justOver.json()).toMatchObject({ error: "too_large", message: expect.stringMatching(/20 МБ/) });
    const huge = await t.upload(Buffer.alloc(30 * MB, 1), "huge.png", "image/png");
    expect(huge.status).toBe(413);
    expect((await huge.json()).error).toBe("too_large");
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("больше 40 мегапикселей → 413 too_large даже в маленьком файле, ничего не записано", async () => {
    const t = await setup();
    const bomb = await picture(8000, 5100, "#fff").png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(20 * MB);
    const response = await t.upload(bomb, "bomb.png", "image/png");
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "too_large", message: expect.stringMatching(/40 Мп/) });
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("GIF и не картинка под видом PNG → 415 unsupported_type", async () => {
    const t = await setup();
    const gif = await t.upload(await picture(10, 10, "#f00").gif().toBuffer(), "a.gif", "image/gif");
    expect(gif.status).toBe(415);
    expect((await gif.json()).error).toBe("unsupported_type");
    const fake = await t.upload(Buffer.from("not an image at all"), "a.png", "image/png");
    expect(fake.status).toBe(415);
    const gifAsPng = await t.upload(await picture(10, 10, "#f00").gif().toBuffer(), "a.png", "image/png");
    expect(gifAsPng.status).toBe(415);
  });

  it("без файла → 422; без входа → 401", async () => {
    const t = await setup();
    const empty = await t.app.request("/api/references", { method: "POST", headers: t.me.headers, body: new FormData() });
    expect(empty.status).toBe(422);
    const anonymous = await t.app.request("/api/references", { method: "POST", body: new FormData() });
    expect(anonymous.status).toBe(401);
  });
});

describe("GET /api/references: свои загруженные", () => {
  const list = async (t: Awaited<ReturnType<typeof setup>>, query = "", session: Session = t.me) => {
    const response = await t.app.request(`/api/references${query}`, { headers: session.headers });
    expect(response.status).toBe(200);
    return uploadedReferencesPageSchema.parse(await response.json());
  };

  it("только свои загруженные, новые первыми; референсы из работ и чужие загрузки не видны", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const first = await t.uploadOk(await picture(300, 200, "#f00").png().toBuffer());
    t.clock.advance(1000);
    const second = await t.uploadOk(await picture(200, 300, "#00f").png().toBuffer());
    await t.uploadOk(await picture(300, 300, "#0f0").png().toBuffer(), "x.png", "image/png", stranger);
    const result = await t.readyResult();
    expect((await t.fromResult(result.id)).status).toBe(201);

    const page = await list(t);
    expect(page.items.map((item) => item.id)).toEqual([second.id, first.id]);
    expect(page.items[0]).toMatchObject({ kind: "image", source: "upload", width: 200, height: 300 });
    expect(page.items[0]!.thumbUrl).toBeTruthy();
    expect(new Date(page.items[1]!.createdAt).getTime()).toBeLessThan(new Date(page.items[0]!.createdAt).getTime());
    expect(page.nextCursor).toBeNull();
    expect((await list(t, "", stranger)).items).toHaveLength(1);
  });

  it("по страницам: курсор — с того места, где кончилась прошлая", async () => {
    const t = await setup();
    const ids: string[] = [];
    for (const color of ["#100", "#200", "#300"]) ids.unshift((await t.uploadOk(await picture(200, 200, color).png().toBuffer())).id);
    const one = await list(t, "?limit=2");
    expect(one.items.map((item) => item.id)).toEqual(ids.slice(0, 2));
    expect(one.nextCursor).toBeTruthy();
    const two = await list(t, `?limit=2&cursor=${one.nextCursor}`);
    expect(two.items.map((item) => item.id)).toEqual(ids.slice(2));
    expect(two.nextCursor).toBeNull();
  });

  it("без входа → 401, кривой курсор → 422", async () => {
    const t = await setup();
    expect((await t.app.request("/api/references")).status).toBe(401);
    expect((await t.app.request("/api/references?cursor=abc", { headers: t.me.headers })).status).toBe(422);
  });
});

describe("POST /api/references/lookup: свежие ссылки для черновика", () => {
  const lookup = (t: Awaited<ReturnType<typeof setup>>, ids: string[], session: Session = t.me) =>
    t.app.request("/api/references/lookup", jsonRequest(session.headers, { ids }));

  it("свои референсы с миниатюрами; чужие и несуществующие пропущены", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const mine = await t.uploadOk(await picture(300, 200, "#f00").png().toBuffer());
    const fromWork = await referenceSchema.parseAsync(await (await t.fromResult((await t.readyResult()).id)).json());
    const foreign = await t.uploadOk(await picture(300, 300, "#0f0").png().toBuffer(), "x.png", "image/png", stranger);
    t.clock.advance(3 * 24 * 60 * 60 * 1000);

    const response = await lookup(t, [mine.id, fromWork.id, foreign.id, "00000000-0000-4000-8000-000000000000"]);
    expect(response.status).toBe(200);
    const { items } = referenceLookupResponseSchema.parse(await response.json());
    expect(items.map((item) => item.id).sort()).toEqual([mine.id, fromWork.id].sort());
    const fresh = items.find((item) => item.id === mine.id)!;
    expect(fresh).toMatchObject({ kind: "image", source: "upload", width: 300, height: 200 });
    // Ссылка студии постоянная: через дни она та же, и браузер берёт миниатюру из своей памяти.
    expect(fresh.thumbUrl).toBe(mine.thumbUrl);
  });

  it("без входа → 401, пустой список → 422", async () => {
    const t = await setup();
    expect((await t.app.request("/api/references/lookup", jsonRequest({}, { ids: [] }))).status).toBe(401);
    expect((await lookup(t, [])).status).toBe(422);
  });
});

describe("запуск с маленьким референсом", () => {
  it("референс меньше 128 px (id передан напрямую) → 422 до списания", async () => {
    const t = await setup();
    const ref = await t.uploadOk(await picture(300, 200, "#123").png().toBuffer());
    await t.db.update(references).set({ width: 100, height: 100 }).where(eq(references.id, ref.id));
    const before = await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id));
    const response = await t.launch({ referenceIds: [ref.id], count: 1 });
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/слишком маленькая/);
    expect(await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id))).toHaveLength(before.length);
  });
});

describe("POST /api/references/from-result", () => {
  it("маленькая работа (меньше 128 px) референсом не становится: 422, строки нет", async () => {
    const t = await setup();
    const work = await t.readyResult();
    await t.db.update(results).set({ width: 100, height: 100 }).where(eq(results.id, work.id));
    const response = await t.fromResult(work.id);
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toMatch(/слишком маленькая/);
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("свой ready-результат: строка result без копии файла, миниатюра результата", async () => {
    const t = await setup();
    const result = await t.readyResult();
    const response = await t.fromResult(result.id);
    expect(response.status).toBe(201);
    const ref = referenceSchema.parse(await response.json());
    expect(ref).toMatchObject({ source: "result", width: result.width, height: result.height });
    expect(ref.thumbUrl).toContain(result.thumbKey!);

    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ source: "result", resultId: result.id, fileKey: null, thumbKey: null });
  });

  it("повтор с тем же результатом отдаёт тот же референс", async () => {
    const t = await setup();
    const result = await t.readyResult();
    const first = await (await t.fromResult(result.id)).json();
    const again = await t.fromResult(result.id);
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(first.id);
  });

  it("два одновременных запроса с тем же результатом (две вкладки) — один референс", async () => {
    const t = await setup();
    const result = await t.readyResult();
    const answers = await Promise.all([t.fromResult(result.id), t.fromResult(result.id)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
    const [a, b] = await Promise.all(answers.map((answer) => answer.json()));
    expect(a.id).toBe(b.id);
    expect(await t.db.select().from(references).where(eq(references.resultId, result.id))).toHaveLength(1);
  });

  it("чужой, несуществующий или не готовый результат → 404", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const theirs = await t.readyResult(stranger);
    expect((await t.fromResult(theirs.id)).status).toBe(404);
    expect((await t.fromResult(crypto.randomUUID())).status).toBe(404);
    const pending = (await (await t.launch({ count: 1 })).json()).results[0].id;
    expect((await t.fromResult(pending)).status).toBe(404);
    expect((await t.app.request("/api/references/from-result", jsonRequest(t.me.headers, { resultId: "x" }))).status).toBe(
      422,
    );
  });
});

describe("POST /api/references/from-result: последний кадр видео", () => {
  it("frame: last → источник video_frame, размер видео, своя миниатюра последнего кадра; файл кадра не копируется", async () => {
    const t = await setup();
    const video = await t.readyVideo();
    const response = await t.fromResult(video.id, t.me, "last");
    expect(response.status).toBe(201);
    const ref = referenceSchema.parse(await response.json());
    expect(ref).toMatchObject({ source: "video_frame", width: 640, height: 360 });
    expect(ref.thumbUrl).toMatch(/^\/files\/u\/[^?]+$/);

    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ source: "video_frame", resultId: video.id, fileKey: null, width: 640, height: 360 });
    // Миниатюра — от последнего кадра, а не от первого кадра видео (его preview у результата).
    expect(row!.thumbKey).not.toBeNull();
    expect(row!.thumbKey).not.toBe(video.thumbKey);
    expect(ref.thumbUrl).toContain(row!.thumbKey!);
  });

  it("повтор с тем же видео отдаёт тот же референс", async () => {
    const t = await setup();
    const video = await t.readyVideo();
    const first = await (await t.fromResult(video.id, t.me, "last")).json();
    const again = await t.fromResult(video.id, t.me, "last");
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(first.id);
  });


  it("два одновременных «Как кадр» с тем же видео — один референс", async () => {
    const t = await setup();
    const video = await t.readyVideo();
    const answers = await Promise.all([t.fromResult(video.id, t.me, "last"), t.fromResult(video.id, t.me, "last")]);
    const [a, b] = await Promise.all(answers.map((answer) => answer.json()));
    expect(a.id).toBe(b.id);
    expect(await t.db.select().from(references).where(eq(references.resultId, video.id))).toHaveLength(1);
  });

  it("запись миниатюры кадра сорвалась (хранилище могло её сохранить) — файла-сироты нет", async () => {
    const t = await setup();
    const video = await t.readyVideo();
    const thumbDir = path.resolve(t.deps.config.files.dir, "u", t.me.user.id, "thumb");
    const before = readdirSync(thumbDir).sort();
    const storage = storageFor(t.deps.config);
    const put = storage.put;
    const spy = vi.spyOn(storage, "put").mockImplementation(async (key, data, mime) => {
      await put.call(storage, key, data, mime);
      if (key.includes("/thumb/")) throw new Error("хранилище не ответило");
    });
    try {
      expect((await t.fromResult(video.id, t.me, "last")).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(readdirSync(thumbDir).sort()).toEqual(before);
    expect(await t.db.select().from(references).where(eq(references.resultId, video.id))).toEqual([]);
  });

  it("frame: last у картинки → 422", async () => {
    const t = await setup();
    const image = await t.readyResult();
    expect((await t.fromResult(image.id, t.me, "last")).status).toBe(422);
  });

  it("не готовое видео → 422", async () => {
    const t = await setup();
    const pending = (await (await t.launch({ count: 1 })).json()).results[0].id;
    await t.db.update(results).set({ kind: "video" }).where(eq(results.id, pending));
    expect((await t.fromResult(pending, t.me, "last")).status).toBe(422);
    expect((await t.fromResult(pending)).status).toBe(422);
  });

  it("чужое или несуществующее видео → 404", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const theirs = await t.readyVideo(stranger);
    expect((await t.fromResult(theirs.id, t.me, "last")).status).toBe(404);
    expect((await t.fromResult(crypto.randomUUID(), t.me, "last")).status).toBe(404);
  });

  it("resolve: кадр video_frame уходит провайдеру картинкой последнего кадра в его размере", async () => {
    const t = await setup();
    const video = await t.readyVideo(t.me, "#d22");
    const frame = referenceSchema.parse(await (await t.fromResult(video.id, t.me, "last")).json());
    const body = videoLaunchBody({ firstFrameId: frame.id }, { first: { id: frame.id, width: 640, height: 360 } });
    const launched = await t.app.request("/api/generations", jsonRequest(t.me.headers, body));
    expect(launched.status).toBe(201);

    const inputs = await videoInputsForGeneration(t.deps, (await launched.json()).generation.id, { name: "elevenlabs", uploadMedia: () => Promise.reject(new Error("роликов нет")) });
    expect(inputs.references).toEqual([]);
    expect(inputs.frames.map((f) => f.slot)).toEqual(["first"]);
    const { dataUri } = inputs.frames[0]!;
    // Kling 4.0 не принимает WebP ни в кадрах, ни в референсах: картинки видео — JPEG.
    expect(dataUri).toMatch(/^data:image\/jpeg;base64,/);
    const picked = sharp(Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64"));
    const meta = await picked.metadata();
    expect([meta.width, meta.height]).toEqual([640, 360]);
    const [red, green] = (await picked.stats()).channels;
    expect(red!.mean).toBeGreaterThan(180);
    expect(green!.mean).toBeLessThan(80);
  });
});

describe("референсы в генерации", () => {
  it("запуск пишет generation_references по порядку; подробности и провайдер получают их в том же порядке", async () => {
    const t = await setup();
    const red = await t.uploadOk(await picture(130, 130, "#f00").png().toBuffer());
    const fromFeed = await (await t.fromResult((await t.readyResult()).id)).json();
    const blue = await t.uploadOk(await picture(160, 128, "#00f").png().toBuffer());
    const order = [blue.id, fromFeed.id, red.id];

    const launched = await t.launch({ referenceIds: order, prompt: "с референсами" });
    expect(launched.status).toBe(201);
    const generationId = (await launched.json()).generation.id;

    const rows = await t.db
      .select()
      .from(generationReferences)
      .where(eq(generationReferences.generationId, generationId))
      .orderBy(generationReferences.position);
    expect(rows.map((r) => [r.position, r.referenceId])).toEqual(order.map((id, i) => [i, id]));

    const details = await (await t.app.request(`/api/generations/${generationId}`, { headers: t.me.headers })).json();
    expect(details.references.map((r: { id: string; source: string }) => [r.id, r.source])).toEqual([
      [blue.id, "upload"],
      [fromFeed.id, "result"],
      [red.id, "upload"],
    ]);
    expect(details.references.every((r: { thumbUrl: string | null }) => r.thumbUrl?.startsWith("/files/"))).toBe(true);

    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const jobs = createGenerationJobs({ ...t.deps, provider: fake, timers });
    stops.push(() => jobs.stop());
    jobs.kick();
    await jobs.idle();
    const task = fake.submitted.find((s) => s.prompt === "с референсами")!;
    if (task.kind === "video") throw new Error("не картинка");
    expect(task.references).toHaveLength(3);
    const sizes = await Promise.all(
      task.references.map(async ({ dataUri }) => {
        expect(dataUri).toMatch(/^data:image\/webp;base64,/);
        const meta = await sharp(Buffer.from(dataUri.slice(dataUri.indexOf(",") + 1), "base64")).metadata();
        return [meta.width, meta.height];
      }),
    );
    // Синий 80×40, результат 3000×1500 ужат до 2048×1024, красный 100×100.
    expect(sizes).toEqual([
      [160, 128],
      [2048, 1024],
      [130, 130],
    ]);
  });

  it("поставщик с загрузкой картинок (Runware): референсы грузятся перед отправкой и уходят ссылкой", async () => {
    const t = await setup();
    const red = await t.uploadOk(await picture(130, 130, "#f00").png().toBuffer());
    const blue = await t.uploadOk(await picture(160, 128, "#00f").png().toBuffer());
    const launched = await t.launch({ referenceIds: [blue.id, red.id], prompt: "со ссылками" });
    expect(launched.status).toBe(201);
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const uploaded: string[] = [];
    const provider = { ...fake, uploadImage: async (dataUri: string) => `https://im.runware.ai/ii/${uploaded.push(dataUri)}` };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    jobs.kick();
    await jobs.idle();
    const task = fake.submitted.find((s) => s.prompt === "со ссылками")!;
    if (task.kind === "video") throw new Error("не картинка");
    expect(uploaded).toHaveLength(2);
    expect(task.references.map((r) => r.url)).toEqual(["https://im.runware.ai/ii/1", "https://im.runware.ai/ii/2"]);
    expect(task.references.map((r) => r.dataUri)).toEqual(uploaded);
  });

  it("загруженная картинка так и не открылась — работа закрыта с возвратом: «Runware недоступен»", async () => {
    const t = await setup();
    const red = await t.uploadOk(await picture(130, 130, "#f00").png().toBuffer());
    const launched = await (await t.launch({ referenceIds: [red.id], prompt: "не открылась" })).json();
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const { MediaUploadError } = await import("@server/providers/types");
    const provider = {
      ...fake,
      uploadImage: async () => {
        throw new MediaUploadError("Runware: загруженная картинка не открылась за минуту (HTTP 503)", false, "provider_unavailable");
      },
    };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    jobs.kick();
    await jobs.idle();
    const [generation] = await t.db.select().from(generations).where(eq(generations.id, launched.generation.id));
    expect(generation).toMatchObject({ status: "failed", errorCode: "provider_unavailable" });
    expect(fake.submitted.some((s) => s.prompt === "не открылась")).toBe(false);
  });

  it("поставщик отказал при загрузке (ключ, деньги) — работа закрыта кодом «сервис недоступен», а не «файл не принят»", async () => {
    const t = await setup();
    const red = await t.uploadOk(await picture(130, 130, "#f00").png().toBuffer());
    const launched = await (await t.launch({ referenceIds: [red.id], prompt: "ключ отключён" })).json();
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const { MediaUploadError } = await import("@server/providers/types");
    const provider = {
      ...fake,
      uploadImage: async () => {
        throw new MediaUploadError("Invalid API key", false, "provider_no_funds");
      },
    };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    jobs.kick();
    await jobs.idle();
    const [generation] = await t.db.select().from(generations).where(eq(generations.id, launched.generation.id));
    expect(generation).toMatchObject({ status: "failed", errorCode: "provider_no_funds" });
  });

  it("чужой или несуществующий референс → 422, ничего не списано и не создано", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db, { balance: 100_000 });
    const theirs = await t.uploadOk(await picture(130, 130, "#0f0").png().toBuffer(), "x.png", "image/png", stranger);
    for (const referenceIds of [[theirs.id], [crypto.randomUUID()]]) {
      const response = await t.launch({ referenceIds });
      expect(response.status).toBe(422);
    }
    expect(await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id))).toHaveLength(0);
  });
});

describe("видео-референсы", () => {
  it("загрузка mp4 → 201 kind video с длиной; файл перекодирован в H.264, частота поднята до 24, первый кадр — миниатюра", async () => {
    const t = await setup();
    const ref = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    expect(ref).toMatchObject({ kind: "video", source: "upload", width: 640, height: 360 });
    expect(ref.durationMs).toBeGreaterThan(2800);
    expect(ref.durationMs).toBeLessThan(3200);
    expect(ref.thumbUrl).toMatch(/^\/files\/u\/[^?]+$/);

    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ kind: "video", mime: "video/mp4", width: 640, height: 360, providerMediaId: null });
    expect(row!.fileKey).toMatch(/\.mp4$/);
    expect(probe(filePath(t.deps.config.files.dir, row!.fileKey!))).toMatchObject({ codec: "h264", fps: 24, width: 640, height: 360 });
  });

  it("«ровно 30 секунд» с лишним кадром принимается и обрезается до предела", async () => {
    const t = await setup();
    const ref = await t.uploadOk(fixture("edge-30s.mp4"), "edge.mp4", "video/mp4");
    expect(ref.kind).toBe("video");
    expect(ref.durationMs).toBeGreaterThan(29_000);
    expect(ref.durationMs).toBeLessThanOrEqual(30_000);
  });

  it("длиннее 30 секунд → 422; не видео под видом mp4 → 422; ничего не записано", async () => {
    const t = await setup();
    const long = await t.upload(fixture("long-31s.mp4"), "long.mp4", "video/mp4");
    expect(long.status).toBe(422);
    expect(JSON.stringify(await long.json())).toContain("Видео длиннее 30 секунд");
    const fake = await t.upload(Buffer.from("не видео"), "fake.mp4", "video/mp4");
    expect(fake.status).toBe(422);
    expect(JSON.stringify(await fake.json())).toContain("В файле нет видео");
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("видео из ленты без frame → референс-видео result со своей копией; повтор — тот же", async () => {
    const t = await setup();
    const video = await t.readyClip();
    const response = await t.fromResult(video.id);
    expect(response.status).toBe(201);
    const ref = referenceSchema.parse(await response.json());
    expect(ref).toMatchObject({ kind: "video", source: "result", width: 640, height: 360 });
    expect(ref.durationMs).toBeGreaterThan(2800);

    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ kind: "video", resultId: video.id });
    expect(probe(filePath(t.deps.config.files.dir, row!.fileKey!)).fps).toBe(24);

    const again = await t.fromResult(video.id);
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(ref.id);
    // Последний кадр того же видео — отдельный референс-картинка.
    const frame = referenceSchema.parse(await (await t.fromResult(video.id, t.me, "last")).json());
    expect(frame).toMatchObject({ kind: "image", source: "video_frame" });
    expect(frame.id).not.toBe(ref.id);
  });

  it("два одновременных «Как референс» с тем же видео — один референс-видео", async () => {
    const t = await setup();
    const video = await t.readyClip();
    const answers = await Promise.all([t.fromResult(video.id), t.fromResult(video.id)]);
    const [a, b] = await Promise.all(answers.map((answer) => answer.json()));
    expect(a.id).toBe(b.id);
    expect(await t.db.select().from(references).where(eq(references.resultId, video.id))).toHaveLength(1);
  });

  it("видео не может быть кадром и не уходит в режиме «Изображение» — 422", async () => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    expect((await t.launch({ referenceIds: [clip.id] })).status).toBe(422);
    const asFrame = videoLaunchBody({ firstFrameId: clip.id }, { first: { id: clip.id, width: 640, height: 360 } });
    expect((await t.app.request("/api/generations", jsonRequest(t.me.headers, asFrame))).status).toBe(422);
    expect(await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id))).toHaveLength(0);
  });

  it("запуск с роликом: цена с видео, ролик грузится в хранилище провайдера один раз, UUID живёт 7 дней", async () => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    // Прозрачная картинка: в JPEG прозрачности нет, фон должен стать белым, а не чёрным.
    const transparent = sharp({ create: { width: 800, height: 450, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
    const picture1 = await t.uploadOk(await transparent.png().toBuffer());
    const clipInput = { id: clip.id, width: 640, height: 360, kind: "video" as const, durationMs: clip.durationMs!, bytes: 0 };
    const [row] = await t.db.select().from(references).where(eq(references.id, clip.id));
    clipInput.bytes = row!.bytes!;
    const pictureInput = { id: picture1.id, width: 800, height: 450 };

    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const jobs = createGenerationJobs({ ...t.deps, provider: fake, timers });
    stops.push(() => jobs.stop());
    const launchWith = async (prompt: string) => {
      const body = videoLaunchBody(
        { modelId: "happywan", resolution: "720p", aspect: "16:9", duration: 5, prompt, referenceIds: [picture1.id, clip.id] },
        { references: [pictureInput, clipInput] },
      );
      const response = await t.app.request("/api/generations", jsonRequest(t.me.headers, body));
      expect(response.status).toBe(201);
      jobs.kick();
      await jobs.idle();
      return fake.submitted.find((task) => task.prompt === prompt)! as import("@server/providers/types").VideoTask;
    };

    const first = await launchWith("первый");
    expect(first.references).toHaveLength(1);
    // Картинки рядом с роликом — тоже JPEG.
    expect(first.references[0]!.dataUri).toMatch(/^data:image\/jpeg;base64,/);
    const sentPixels = await sharp(Buffer.from(first.references[0]!.dataUri.split(",")[1]!, "base64")).raw().toBuffer();
    expect(Math.min(sentPixels[0]!, sentPixels[1]!, sentPixels[2]!)).toBeGreaterThan(240);
    expect(first.videoReferences).toEqual([{ mediaId: expect.any(String), bytes: expect.any(Number), durationMs: 3000 }]);
    expect(fake.uploadedMedia).toHaveLength(1);
    expect(fake.uploadedMedia[0]).toMatch(/^data:video\/mp4;base64,/);
    const [cached] = await t.db.select().from(providerMedia).where(eq(providerMedia.referenceId, clip.id));
    expect(cached).toMatchObject({ provider: "elevenlabs", mediaId: first.videoReferences![0]!.mediaId });

    const second = await launchWith("второй");
    expect(second.videoReferences).toEqual(first.videoReferences);
    expect(fake.uploadedMedia).toHaveLength(1);

    t.clock.advance(8 * 24 * 60 * 60_000);
    const third = await launchWith("третий");
    expect(fake.uploadedMedia).toHaveLength(2);
    expect(third.videoReferences![0]!.mediaId).not.toBe(first.videoReferences![0]!.mediaId);
  });

  it("сбой загрузки ролика с повтором — генерация не падает, уходит позже", async () => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    const [row] = await t.db.select().from(references).where(eq(references.id, clip.id));
    const clipInput = { id: clip.id, width: 640, height: 360, kind: "video" as const, durationMs: clip.durationMs!, bytes: row!.bytes! };
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    let failures = 1;
    const { MediaUploadError } = await import("@server/providers/types");
    const provider = {
      ...fake,
      uploadMedia: async (dataUri: string) => {
        if (failures-- > 0) throw new MediaUploadError("сеть", true);
        return fake.uploadMedia(dataUri);
      },
    };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    const body = videoLaunchBody(
      { modelId: "happywan", resolution: "720p", aspect: "16:9", duration: 5, prompt: "с повтором", referenceIds: [clip.id] },
      { references: [clipInput] },
    );
    const launched = await (await t.app.request("/api/generations", jsonRequest(t.me.headers, body))).json();
    jobs.kick();
    await jobs.idle();
    const status = async () => (await t.db.select().from(generations).where(eq(generations.id, launched.generation.id)))[0]!.status;
    expect(await status()).toBe("queued");
    timers.fireNext();
    await jobs.idle();
    expect(await status()).toBe("running");
    expect(fake.uploadedMedia).toHaveLength(1);
  });

  it.each([
    ["поставщик не принял ролик", "reference_rejected"],
    ["сбой не про настройки (чтение файла)", "unknown"],
  ] as const)("задача не собралась: %s → %s", async (_case, errorCode) => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    const [row] = await t.db.select().from(references).where(eq(references.id, clip.id));
    const clipInput = { id: clip.id, width: 640, height: 360, kind: "video" as const, durationMs: clip.durationMs!, bytes: row!.bytes! };
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const { MediaUploadError } = await import("@server/providers/types");
    const provider = {
      ...fake,
      uploadMedia: async () => {
        throw errorCode === "reference_rejected" ? new MediaUploadError("файл не принят", false) : new Error("EIO: чтение не удалось");
      },
    };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    const body = videoLaunchBody(
      { modelId: "happywan", resolution: "720p", aspect: "16:9", duration: 5, prompt: "не собралась", referenceIds: [clip.id] },
      { references: [clipInput] },
    );
    const launched = await (await t.app.request("/api/generations", jsonRequest(t.me.headers, body))).json();
    jobs.kick();
    await jobs.idle();
    const [generation] = await t.db.select().from(generations).where(eq(generations.id, launched.generation.id));
    expect(generation).toMatchObject({ status: "failed", errorCode });
  });

  it("две копии сервера грузят один ролик в Runware — обе берут первую запомненную загрузку", async () => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    const [row] = await t.db.select().from(references).where(eq(references.id, clip.id));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let uploads = 0;
    const uploader = {
      name: "elevenlabs" as const,
      referencesBy: "url" as const,
      // Первая загрузка (копия B) задерживается, пока вторая (копия A) не запомнит свою.
      uploadMedia: async () => (++uploads === 1 ? held.then(() => "media-b") : "media-a"),
    };
    const late = providerMediaOf(t.deps, row!, uploader);
    await expect.poll(() => uploads).toBe(1);
    expect(await providerMediaOf(t.deps, row!, uploader)).toBe("media-a");
    release();
    expect(await late).toBe("media-a");

    const [remembered] = await t.db.select({ mediaId: providerMedia.mediaId }).from(providerMedia).where(eq(providerMedia.referenceId, clip.id));
    expect(remembered?.mediaId).toBe("media-a");
  });

  it("provider_media привязан к keySetId: смена набора ключей ElevenLabs никогда не отдаёт asset_id из старого аккаунта", async () => {
    const t = await setup();
    const clip = await t.uploadOk(CLIP, "clip.mp4", "video/mp4");
    const [row] = await t.db.select().from(references).where(eq(references.id, clip.id));

    const keySetA = crypto.randomUUID();
    const keySetB = crypto.randomUUID();
    await t.db.insert(keySets).values([
      { id: keySetA, name: "Набор A", elevenlabsKey: "enc-a" },
      { id: keySetB, name: "Набор B", elevenlabsKey: "enc-b" },
    ]);

    let uploadsA = 0;
    let uploadsB = 0;
    const uploaderA = { name: "elevenlabs" as const, uploadMedia: async () => `asset_a_${++uploadsA}` };
    const uploaderB = { name: "elevenlabs" as const, uploadMedia: async () => `asset_b_${++uploadsB}` };

    // 1. Загрузка на наборе A запоминается и переиспользуется в пределах набора A
    expect(await providerMediaOf(t.deps, row!, uploaderA, undefined, keySetA)).toBe("asset_a_1");
    expect(await providerMediaOf(t.deps, row!, uploaderA, undefined, keySetA)).toBe("asset_a_1");
    expect(uploadsA).toBe(1);

    // 2. Перевели клиента на набор B: чужой asset_a_1 НИКОГДА не возвращается, идёт новая загрузка на B
    expect(await providerMediaOf(t.deps, row!, uploaderB, undefined, keySetB)).toBe("asset_b_1");
    expect(uploadsB).toBe(1);
    expect(await providerMediaOf(t.deps, row!, uploaderB, undefined, keySetB)).toBe("asset_b_1");
    expect(uploadsB).toBe(1);

    // 3. Строка в provider_media хранит актуальный keySetId
    const [cached] = await t.db.select().from(providerMedia).where(eq(providerMedia.referenceId, clip.id));
    expect(cached).toMatchObject({ provider: "elevenlabs", keySetId: keySetB, mediaId: "asset_b_1" });

    // 4. Устаревшая строка без keySetId (до миграции) не подмешивается в набор A
    await t.db.update(providerMedia).set({ keySetId: null, mediaId: "legacy_asset" }).where(eq(providerMedia.referenceId, clip.id));
    expect(await providerMediaOf(t.deps, row!, uploaderA, undefined, keySetA)).toBe("asset_a_2");
    expect(uploadsA).toBe(2);
  });
});

const audioFixture = (name: string) => readFileSync(new URL(`../fixtures/audio/${name}`, import.meta.url));

/** Кодек и длина звуковой дорожки — ffprobe. */
function probeAudio(file: string): { codec: string; durationMs: number; video: boolean } {
  const out = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json", file], { encoding: "utf8" }),
  );
  const audio = out.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio");
  return {
    codec: audio?.codec_name,
    durationMs: Math.round(Number(out.format.duration) * 1000),
    video: out.streams.some((stream: { codec_type: string }) => stream.codec_type === "video"),
  };
}

describe("аудио-референсы", () => {
  it("запись диктофона (M4A) → 201 kind audio с длиной и размером, без миниатюры; файл — MP3", async () => {
    const t = await setup();
    const ref = await t.uploadOk(audioFixture("voice-3s.m4a"), "Голос.m4a", "audio/x-m4a");
    expect(ref).toMatchObject({ kind: "audio", source: "upload", thumbUrl: null, width: 0, height: 0 });
    expect(ref.durationMs).toBeGreaterThan(2800);
    expect(ref.durationMs).toBeLessThan(3200);
    const [row] = await t.db.select().from(references).where(eq(references.id, ref.id));
    expect(row).toMatchObject({ kind: "audio", mime: "audio/mpeg", thumbKey: null, providerMediaId: null });
    expect(row!.fileKey).toMatch(/\.mp3$/);
    expect(ref.bytes).toBe(row!.bytes);
    expect(probeAudio(filePath(t.deps.config.files.dir, row!.fileKey!))).toMatchObject({ codec: "mp3", video: false });
  });

  it("WAV принимается; тот же файл второй раз — тот же референс", async () => {
    const t = await setup();
    const ref = await t.uploadOk(audioFixture("tone-2s.wav"), "tone.wav", "audio/wav");
    expect(ref.kind).toBe("audio");
    const again = await t.upload(audioFixture("tone-2s.wav"), "copy.wav", "audio/wav");
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe(ref.id);
  });

  it("любое название звука, которое знает панель, сервер тоже принимает как аудио", async () => {
    const t = await setup();
    const voice = audioFixture("voice-3s.m4a");
    for (const [name, type] of [
      ["voice.aac", "application/octet-stream"],
      ["voice.oga", ""],
      ["rec.webm", "audio/webm;codecs=opus"],
      ["voice.m4a", "audio/x-aac"],
      ["VOICE.M4A", "Audio/MP4"],
    ] as const) {
      const response = await t.upload(Buffer.concat([voice, Buffer.from(name)]), name, type);
      expect(response.status, `${name} ${type}`).toBe(201);
      expect((await response.json()).kind).toBe("audio");
    }
  });

  it("неподходящий формат называет все форматы звука", async () => {
    const t = await setup();
    const response = await t.upload(Buffer.from("x"), "voice.flac", "audio/flac");
    expect(response.status).toBe(415);
    expect(JSON.stringify(await response.json())).toContain("MP3, WAV, M4A, AAC или OGG");
  });

  it("«ровно 20 секунд» с запасом принимается и обрезается до предела", async () => {
    const t = await setup();
    const ref = await t.uploadOk(audioFixture("edge-20s.mp3"), "edge.mp3", "audio/mpeg");
    expect(ref.durationMs).toBeGreaterThan(19_000);
    expect(ref.durationMs).toBeLessThanOrEqual(20_100);
  });

  it("длиннее 20 секунд → 422; не звук под видом mp3 → 422; ничего не записано", async () => {
    const t = await setup();
    const long = await t.upload(audioFixture("long-21s.mp3"), "long.mp3", "audio/mpeg");
    expect(long.status).toBe(422);
    expect(JSON.stringify(await long.json())).toContain("Аудио длиннее 20 секунд");
    const fake = await t.upload(Buffer.from("не звук"), "fake.mp3", "audio/mpeg");
    expect(fake.status).toBe(422);
    expect(JSON.stringify(await fake.json())).toContain("В файле нет звука");
    expect(await t.db.select().from(references).where(eq(references.userId, t.me.user.id))).toHaveLength(0);
  });

  it("GET /api/references/:id/audio ведёт к постоянной ссылке своего файла; чужой и картинка — 404", async () => {
    const t = await setup();
    const ref = await t.uploadOk(audioFixture("voice-3s.m4a"), "voice.m4a", "audio/mp4");
    const response = await t.app.request(`/api/references/${ref.id}/audio`, { headers: t.me.headers });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/^\/files\/u\/[^?]+\.mp3$/);
    const stranger = await loginAs(t.db, { balance: 0 });
    expect((await t.app.request(`/api/references/${ref.id}/audio`, { headers: stranger.headers })).status).toBe(404);
    const image = await t.uploadOk(await picture(300, 300, "#09f").png().toBuffer());
    expect((await t.app.request(`/api/references/${image.id}/audio`, { headers: t.me.headers })).status).toBe(404);
  });

  it("аудио не уходит кадром и в режиме «Изображение» — 422", async () => {
    const t = await setup();
    const voice = await t.uploadOk(audioFixture("voice-3s.m4a"), "voice.m4a", "audio/mp4");
    expect((await t.launch({ referenceIds: [voice.id] })).status).toBe(422);
    const asFrame = videoLaunchBody({ modelId: "wan-2.6", resolution: "720p", aspect: "16:9", firstFrameId: voice.id }, { first: { id: voice.id, width: 0, height: 0 } });
    expect((await t.app.request("/api/generations", jsonRequest(t.me.headers, asFrame))).status).toBe(422);
    expect(await t.db.select().from(generations).where(eq(generations.userId, t.me.user.id))).toHaveLength(0);
  });

  it("Runware не принял звук FLUX: кредиты вернулись, причина — про файл, а не про настройки", async () => {
    const t = await setup();
    const voice = await t.uploadOk(audioFixture("voice-3s.m4a"), "voice.m4a", "audio/mp4");
    const face = await t.uploadOk(await picture(800, 800, "#c84").png().toBuffer());
    const [row] = await t.db.select().from(references).where(eq(references.id, voice.id));
    const voiceInput = { id: voice.id, width: 0, height: 0, kind: "audio" as const, durationMs: voice.durationMs!, bytes: row!.bytes! };
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const { MediaUploadError } = await import("@server/providers/types");
    const provider = { ...fake, uploadMedia: async () => Promise.reject(new MediaUploadError("Runware: unsupported audio", false)) };
    const jobs = createGenerationJobs({ ...t.deps, provider, timers });
    stops.push(() => jobs.stop());
    const balance = async () => (await t.db.select({ balance: users.balance }).from(users).where(eq(users.id, t.me.user.id)))[0]!.balance;
    const before = await balance();
    const body = videoLaunchBody(
      { modelId: "wan-2.6", resolution: "720p", aspect: "16:9", duration: 5, prompt: "говорит голосом @Audio_1", referenceIds: [voice.id] },
      { references: [voiceInput] },
    );
    const launched = await (await t.app.request("/api/generations", jsonRequest(t.me.headers, body))).json();
    expect(await balance()).toBeLessThan(before);
    jobs.kick();
    await jobs.idle();
    expect(await balance()).toBe(before);
    const shown = await (await t.app.request(`/api/generations/${launched.generation.id}`, { headers: t.me.headers })).json();
    expect(shown).toMatchObject({ status: "failed", error: { code: "reference_rejected" } });
    expect(shown.error.message).toMatch(/файл/);
    expect(shown.error.message).not.toMatch(/настройки/);
  });

  it("запуск FLUX с голосом: звук грузится в хранилище провайдера MP3, уходит отдельно от картинок, роль reference", async () => {
    const t = await setup();
    const voice = await t.uploadOk(audioFixture("voice-3s.m4a"), "voice.m4a", "audio/mp4");
    const face = await t.uploadOk(await picture(800, 800, "#c84").png().toBuffer());
    const [row] = await t.db.select().from(references).where(eq(references.id, voice.id));
    const voiceInput = { id: voice.id, width: 0, height: 0, kind: "audio" as const, durationMs: voice.durationMs!, bytes: row!.bytes! };
    const timers = createManualTimers(t.clock);
    const fake = createFakeProvider({ delayMs: 1000, now: () => t.clock.ms() });
    const jobs = createGenerationJobs({ ...t.deps, provider: fake, timers });
    stops.push(() => jobs.stop());
    const body = videoLaunchBody(
      { modelId: "wan-2.6", resolution: "720p", aspect: "16:9", duration: 5, prompt: "говорит голосом @Audio_1", referenceIds: [voice.id] },
      { references: [voiceInput] },
    );
    const response = await t.app.request("/api/generations", jsonRequest(t.me.headers, body));
    expect(response.status).toBe(201);
    const launched = await response.json();
    jobs.kick();
    await jobs.idle();
    const task = fake.submitted.find((s) => s.kind === "video") as import("@server/providers/types").VideoTask;
    expect(task.references).toHaveLength(0);
    expect(task.audioReferences).toEqual([{ mediaId: expect.any(String), bytes: row!.bytes, durationMs: voice.durationMs }]);
    expect(fake.uploadedMedia).toEqual([expect.stringMatching(/^data:audio\/mpeg;base64,/)]);
    const roles = await t.db.select().from(generationReferences).where(eq(generationReferences.generationId, launched.generation.id));
    expect(roles.map((r) => [r.referenceId, r.role])).toEqual([[voice.id, "reference"]]);
  });

  it("sizedForGeneration передаёт bytes для картинок-референсов и кадров (из загрузки, результата и последнего кадра видео)", async () => {
    const t = await setup();
    const uploaded = await t.uploadOk(await picture(800, 600, "#48c").png().toBuffer());
    const [uploadedRow] = await t.db.select().from(references).where(eq(references.id, uploaded.id));

    const imageRes = await t.readyResult();
    const fromImage = referenceSchema.parse(await (await t.fromResult(imageRes.id)).json());

    const videoRes = await t.readyVideo(t.me, "#c42");
    const fromFrame = referenceSchema.parse(await (await t.fromResult(videoRes.id, t.me, "last")).json());
    const frameStat = await storageFor(t.deps.config).stat(videoRes.lastFrameKey!);
    expect(frameStat).not.toBeNull();

    const inputs = await sizedForGeneration(t.deps, t.me.user.id, [uploaded.id, fromImage.id, fromFrame.id], "referenceIds", { videos: true });
    expect(inputs[0]!.bytes).toBe(uploadedRow!.bytes);
    expect(inputs[1]!.bytes).toBe(imageRes.bytes);
    expect(inputs[2]!.bytes).toBe(frameStat!.size);
  });

  it("все DTO референсов (upload, from-result, lookup, /api/references, GET /api/generations/:id) возвращают фактический bytes картинок (для video_frame — вес кадра, не видео)", async () => {
    const t = await setup();
    const uploaded = await t.uploadOk(await picture(800, 600, "#48c").png().toBuffer());
    const [uploadedRow] = await t.db.select().from(references).where(eq(references.id, uploaded.id));
    expect(uploaded.bytes).toBe(uploadedRow!.bytes);
    expect(uploaded.bytes).toBeGreaterThan(0);

    const imageRes = await t.readyResult();
    const fromImage = referenceSchema.parse(await (await t.fromResult(imageRes.id)).json());
    expect(fromImage.bytes).toBe(imageRes.bytes);
    expect(fromImage.bytes).toBeGreaterThan(0);

    const videoRes = await t.readyVideo(t.me, "#c42");
    const frameStat = await storageFor(t.deps.config).stat(videoRes.lastFrameKey!);
    expect(frameStat).not.toBeNull();
    // Убедимся, что вес видео отличается от веса кадра, чтобы точно поймать подмену
    await t.db.update(results).set({ bytes: frameStat!.size + 999_999 }).where(eq(results.id, videoRes.id));
    const fromFrame = referenceSchema.parse(await (await t.fromResult(videoRes.id, t.me, "last")).json());
    expect(fromFrame.bytes).toBe(frameStat!.size);
    expect(fromFrame.bytes).not.toBe(frameStat!.size + 999_999);

    // lookup (own.ts)
    const lookupRes = await t.app.request("/api/references/lookup", jsonRequest(t.me.headers, { ids: [uploaded.id, fromImage.id, fromFrame.id] }));
    expect(lookupRes.status).toBe(200);
    const lookupItems = referenceLookupResponseSchema.parse(await lookupRes.json()).items;
    const byId = new Map(lookupItems.map((i) => [i.id, i]));
    expect(byId.get(uploaded.id)!.bytes).toBe(uploadedRow!.bytes);
    expect(byId.get(fromImage.id)!.bytes).toBe(imageRes.bytes);
    expect(byId.get(fromFrame.id)!.bytes).toBe(frameStat!.size);

    // GET /api/references (uploaded.ts)
    const listRes = await t.app.request("/api/references?limit=50", { headers: t.me.headers });
    expect(listRes.status).toBe(200);
    const listed = uploadedReferencesPageSchema.parse(await listRes.json()).items.find((i) => i.id === uploaded.id);
    expect(listed!.bytes).toBe(uploadedRow!.bytes);

    // GET /api/generations/:id (resolve.ts -> listForGeneration / framesForGeneration)
    const genRes = await t.launch({ referenceIds: [uploaded.id, fromImage.id, fromFrame.id], count: 1 });
    expect(genRes.status).toBe(201);
    const genId = (await genRes.json()).generation.id as string;
    const detailsRes = await t.app.request(`/api/generations/${genId}`, { headers: t.me.headers });
    expect(detailsRes.status).toBe(200);
    const details = (await detailsRes.json()) as { references: Array<{ id: string; bytes: number | null }> };
    const detById = new Map(details.references.map((r) => [r.id, r]));
    expect(detById.get(uploaded.id)!.bytes).toBe(uploadedRow!.bytes);
    expect(detById.get(fromImage.id)!.bytes).toBe(imageRes.bytes);
    expect(detById.get(fromFrame.id)!.bytes).toBe(frameStat!.size);
  });

  it("крупный студийный PNG (> 5 МБ), который уменьшается и перекодируется перед отправкой в видеомодель, получает согласованный итоговый bytes <= 5 МБ", async () => {
    const t = await setup();
    const imageRes = await t.readyResult();
    // Имитируем тяжёлый 6 МБ PNG-исходник в БД (на диске валидная PNG-картинка, которая в JPEG q92 весит килобайты)
    await t.db.update(results).set({ bytes: 6 * MB }).where(eq(results.id, imageRes.id));
    const fromImage = referenceSchema.parse(await (await t.fromResult(imageRes.id)).json());
    const [input] = await sizedForGeneration(t.deps, t.me.user.id, [fromImage.id], "referenceIds", { videos: true });
    expect(fromImage.bytes).not.toBeNull();
    expect(fromImage.bytes!).toBeLessThanOrEqual(5 * MB);
    expect(input!.bytes).toBe(fromImage.bytes);
  });
});
