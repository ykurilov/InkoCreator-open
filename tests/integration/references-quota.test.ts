import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { newId } from "@server/db/ids";
import { references } from "@server/db/schema";
import { assertUploadsNotFullBeforeParse, UploadsFullError } from "@server/references/room";
import { REFERENCE_LIMITS, VIDEO_REFERENCE_LIMITS } from "@shared/limits";
import { referenceSchema } from "@shared/api/references";
import { createTestApp, testConfig } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { createManualClock } from "../helpers/timers";
import { useTestDatabase } from "./setup/db";

// Предел общего объёма своих загрузок на человека (config.referenceUploadsMaxBytes): пути загрузки —
// студия и одноразовая ссылка. Уже загруженное сверх предела не удаляется.

const testDb = useTestDatabase();

const CLIP = readFileSync(new URL("../fixtures/video/clip-640x360-16fps.mp4", import.meta.url));
const png = (color: string) => sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).png().toBuffer();

async function setup(limitBytes: number) {
  const db = testDb.current.db;
  const clock = createManualClock(new Date());
  const { app, deps } = createTestApp(db, { clock, config: testConfig({ referenceUploadsMaxBytes: limitBytes }) });
  const me = await loginAs(db, { balance: 100_000 });
  const upload = (data: Buffer, name = "ref.png", type = "image/png") => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(data)], name, { type }));
    return app.request("/api/references", { method: "POST", headers: me.headers, body: form });
  };
  /** Прежняя загрузка заданного объёма: файл не нужен, считается строка. */
  const seed = async (bytes: number, patch: Partial<typeof references.$inferInsert> = {}) => {
    const id = newId();
    await db.insert(references).values({
      id,
      userId: me.user.id,
      source: "upload",
      fileKey: `u/${me.user.id}/reference/${id}.webp`,
      bytes,
      mime: "image/webp",
      createdAt: clock.now(),
      ...patch,
    });
    return id;
  };
  const rows = () => db.select().from(references).where(eq(references.userId, me.user.id));
  const files = () => {
    const dir = path.join(deps.config.files.dir, "u", me.user.id);
    try {
      return readdirSync(dir, { recursive: true }).filter((name) => /\.\w+$/.test(String(name)));
    } catch {
      return [];
    }
  };
  return { db, app, deps, me, upload, seed, rows, files };
}

describe("предел объёма загрузок", () => {
  it("место кончилось — понятный отказ 413 uploads_full: что случилось и что сделать; ни строки, ни файлов", async () => {
    const t = await setup(1_000_000);
    await t.seed(1_000_000);
    const response = await t.upload(await png("#c50"));
    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body.error).toBe("uploads_full");
    expect(body.message).toMatch(/закончилось/);
    expect(body.message).toMatch(/Из загруженных/);
    expect(body).toMatchObject({ usedBytes: 1_000_000, limitBytes: 1_000_000 });
    expect(await t.rows()).toHaveLength(1);
    expect(t.files()).toEqual([]);
  });

  it("файл не помещается в остаток — отказ с объёмом; поместился — загружен", async () => {
    const t = await setup(1_000_000);
    await t.seed(999_990);
    const refused = await t.upload(await png("#c51"));
    expect(refused.status).toBe(413);
    const body = await refused.json();
    expect(body.error).toBe("uploads_full");
    expect(body.message).toMatch(/не помещается/);
    expect(t.files()).toEqual([]);

    const roomy = await setup(1_000_000);
    await roomy.seed(500_000);
    const ok = await roomy.upload(await png("#c52"));
    expect(ok.status).toBe(201);
    referenceSchema.parse(await ok.json());
  });

  it("убранные из окна загрузки тоже занимают место: их файлы остаются на сервере", async () => {
    const t = await setup(1_000_000);
    await t.seed(1_000_000, { removedAt: new Date() });
    expect((await t.upload(await png("#c53"))).status).toBe(413);
  });

  it("тот же файл повторно при полном месте — прежний референс, без отказа", async () => {
    const t = await setup(1_000_000);
    const picture = await png("#c55");
    const first = await t.upload(picture);
    expect(first.status).toBe(201);
    const ref = referenceSchema.parse(await first.json());
    await t.seed(1_000_000);
    const again = await t.upload(picture);
    expect(again.status).toBe(200);
    expect(referenceSchema.parse(await again.json()).id).toBe(ref.id);
  });

  it("уже загруженное сверх предела не удаляется", async () => {
    const t = await setup(1_000_000);
    await t.seed(800_000);
    await t.seed(800_000);
    expect((await t.upload(await png("#c56"))).status).toBe(413);
    expect(await t.rows()).toHaveLength(2);
  });

  it("видео при полном месте — отказ до обработки ролика", async () => {
    const t = await setup(1_000_000);
    await t.seed(1_000_000);
    const response = await t.upload(CLIP, "clip.mp4", "video/mp4");
    expect(response.status).toBe(413);
    expect((await response.json()).error).toBe("uploads_full");
    expect(t.files()).toEqual([]);
  });

  it("видео больше остатка — отказ после сжатия, сжатые файлы убраны", async () => {
    const t = await setup(1_000_000);
    await t.seed(1_000_000 - 1_000);
    const response = await t.upload(CLIP, "clip.mp4", "video/mp4");
    expect(response.status).toBe(413);
    expect((await response.json()).message).toMatch(/не помещается/);
    expect(await t.rows()).toHaveLength(1);
    expect(t.files()).toEqual([]);
  });

  it("одновременные загрузки не проходят вдвоём сверх предела", async () => {
    const t = await setup(1_000_000);
    const pictures = await Promise.all(["#101", "#202", "#303", "#404"].map(png));
    const sizes = await Promise.all(
      pictures.map(async (picture) => (await sharp(picture).webp({ quality: 90 }).toBuffer()).length),
    );
    // Места — ровно на одну.
    await t.seed(1_000_000 - Math.max(...sizes) - 1);
    const statuses = (await Promise.all(pictures.map((picture) => t.upload(picture)))).map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 413)).toHaveLength(3);
  });

  it("залп параллельных загрузок сверх очереди получает быстрый 429 до чтения тела", async () => {
    const t = await setup(50_000_000);
    const data = await png("#505");
    const releases: Array<() => void> = [];
    let bodiesRead = 0;

    const slowRequest = (index: number) => {
      const boundary = `----test-boundary-${index}`;
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="r${index}.png"\r\nContent-Type: image/png\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      let pulled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (pulled) {
            controller.close();
            return;
          }
          pulled = true;
          bodiesRead += 1;
          controller.enqueue(head);
          await new Promise<void>((resolve) => releases.push(resolve));
          controller.enqueue(data);
          controller.enqueue(tail);
          controller.close();
        },
      }, { highWaterMark: 0 });
      return t.app.request("/api/references", {
        method: "POST",
        headers: { ...t.me.headers, "content-type": `multipart/form-data; boundary=${boundary}` },
        body,
        // @ts-expect-error Node fetch duplex option for streaming request body
        duplex: "half",
      });
    };

    const requests = Array.from({ length: 20 }, (_, i) => slowRequest(i));
    // Даём активным слотам дойти до чтения тела, а лишним — сразу отбиться с 429.
    await vi.waitFor(() => {
      expect(bodiesRead).toBeGreaterThan(0);
    }, { timeout: 3000, interval: 20 });
    // В работе не больше 2 потоков на пользователя.
    expect(bodiesRead).toBeLessThanOrEqual(2);

    // Поочерёдно отпускаем все открытые потоки, пока промисы не завершатся.
    let done = false;
    const all = Promise.all(requests).finally(() => (done = true));
    while (!done) {
      while (releases.length > 0) releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const responses = await all;
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    expect(statuses.filter((s) => s === 200 || s === 201)).toHaveLength(16);
  });

  it("ранняя проверка квоты пропускает дубликат видео >20 МБ (до общего лимита видео) при полной квоте", async () => {
    const t = await setup(1_000_000);
    await t.seed(1_000_000, { contentHash: "deadbeef".repeat(8) });
    const thirtyMb = 30 * 1024 * 1024;
    const maxMultipart = Math.max(REFERENCE_LIMITS.maxReferenceBytes, VIDEO_REFERENCE_LIMITS.maxBytes) + 1024 * 1024;

    // 30 МБ > 20 МБ (лимит картинок), но <= лимита видео: ранняя проверка не режет дубликат.
    await expect(assertUploadsNotFullBeforeParse(t.deps, t.me.user.id, thirtyMb)).resolves.toBeUndefined();
    // Сверх общего лимита multipart всё равно отсекается сразу.
    await expect(assertUploadsNotFullBeforeParse(t.deps, t.me.user.id, maxMultipart + 1)).rejects.toBeInstanceOf(UploadsFullError);
  });
});
