import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { madeInStudio } from "@server/shares/origin";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generationReferences, generations, references, results, users, workShares } from "@server/db/schema";
import { fileKey, processImage, readFile, saveFile, saveResultImage } from "@server/files/index";
import { CHARACTER_SHEET_MODEL_ID } from "@shared/api/character-sheets";
import { COLOR_MODEL_ID, CROP_MODEL_ID, LAYERS_MODEL_ID } from "@shared/api/edit-kinds";
import { referenceSchema } from "@shared/api/references";
import { adminShareListSchema, SHARE_NOT_FROM_STUDIO, SHARE_NOT_READY, SHARE_TOKEN_PATTERN, shareStatusSchema } from "@shared/api/shares";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// «Поделиться»: публикация своей работы на открытой странице /w/<токен>, снятие автором и
// админом, запрет для загрузок и их правок без генерации.

const testDb = useTestDatabase();

const BASE = "https://inkocreator.test";
const PROMPT = "секретный промпт про рыжего кота";
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url, publicBaseUrl: BASE }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const APPLE = readFileSync("tests/fixtures/images/apple.webp");
const TINY_VIDEO = readFileSync("tests/fixtures/video/tiny.mp4");

async function png(width = 320, height = 240, color = "#d0602a") {
  return sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer();
}

type WorkOptions = {
  modelId?: string;
  sourceResultId?: string;
  referenceIds?: string[];
  patch?: Partial<typeof results.$inferInsert>;
};

/** Готовая картинка в ленте: генерация (по умолчанию — модель) и её результат. */
async function work(userId: string, options: WorkOptions = {}) {
  const resultId = newId();
  const generationId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data: await png() });
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: PROMPT,
    modelId: options.modelId ?? "gpt-image-2.5-flare",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    sourceResultId: options.sourceResultId ?? null,
    createdAt: now,
  });
  if (options.referenceIds?.length) {
    await testDb.current.db
      .insert(generationReferences)
      .values(options.referenceIds.map((referenceId, position) => ({ generationId, referenceId, role: "reference" as const, position })));
  }
  await testDb.current.db
    .insert(results)
    .values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now, ...options.patch });
  return { id: resultId, generationId, ...saved };
}

/** Готовое видео: файл, превью-кадр и прочие ключи. */
async function videoWork(userId: string) {
  const resultId = newId();
  const generationId = newId();
  const frame = await processImage(await png(640, 360, "#2a60d0"));
  const keys = {
    originalKey: fileKey(userId, "video", resultId, "mp4"),
    previewKey: fileKey(userId, "preview", resultId, "webp"),
    thumbKey: fileKey(userId, "thumb", resultId, "webp"),
    clipKey: fileKey(userId, "clip", resultId, "mp4"),
    lastFrameKey: fileKey(userId, "frame", resultId, "png"),
  };
  await saveFile(deps.config, keys.originalKey, TINY_VIDEO, "video/mp4");
  await saveFile(deps.config, keys.previewKey, frame.preview, "image/webp");
  await saveFile(deps.config, keys.thumbKey, frame.thumb, "image/webp");
  await saveFile(deps.config, keys.clipKey, TINY_VIDEO, "video/mp4");
  await saveFile(deps.config, keys.lastFrameKey, frame.original, "image/png");
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: PROMPT,
    modelId: "minimax-h3-fast",
    kind: "video",
    params: { kind: "video", resolution: "480p", aspect: "16:9", duration: 5, mode: "text" } as never,
    count: 1,
    pricePerImage: 10,
    priceTotal: 10,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({
    id: resultId,
    generationId,
    userId,
    variantIndex: 0,
    kind: "video",
    status: "ready",
    width: 640,
    height: 360,
    ...keys,
    durationMs: 5000,
    hasAudio: false,
    mime: "video/mp4",
    createdAt: now,
    readyAt: now,
  });
  return { id: resultId, ...keys };
}

async function upload(session: Session, data: Buffer = APPLE) {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(data)], "photo.webp", { type: "image/webp" }));
  const response = await app.request("/api/references", { method: "POST", headers: session.headers, body: form });
  expect([200, 201]).toContain(response.status);
  return referenceSchema.parse(await response.json()).id;
}

/** Референс из своей работы — как «Как референс» в просмотре. */
async function referenceOfResult(userId: string, resultId: string) {
  const id = newId();
  await testDb.current.db.insert(references).values({ id, userId, source: "result", resultId, width: 320, height: 240 });
  return id;
}

const shareUrl = (resultId: string) => `/api/results/${resultId}/share`;
const status = async (session: Session, resultId: string) => {
  const response = await app.request(shareUrl(resultId), { headers: session.headers });
  expect(response.status).toBe(200);
  return shareStatusSchema.parse(await response.json());
};
const publish = (session: Session, resultId: string) => app.request(shareUrl(resultId), { method: "POST", headers: session.headers });
const unpublish = (session: Session, resultId: string) => app.request(shareUrl(resultId), { method: "DELETE", headers: session.headers });

async function published(session: Session, resultId: string) {
  const response = await publish(session, resultId);
  expect(response.status).toBe(200);
  const body = shareStatusSchema.parse(await response.json());
  expect(body.url).not.toBeNull();
  return { url: body.url!, path: new URL(body.url!).pathname, token: new URL(body.url!).pathname.slice(3) };
}

describe("публикация своей работы", () => {
  it("опубликовать → ссылка /w/<токен> на публичный адрес; повтор и окно показывают ту же ссылку", async () => {
    const me = await loginAs(testDb.current.db);
    const mine = await work(me.user.id);
    expect(await status(me, mine.id)).toEqual({ publishable: true, reason: null, url: null });

    const first = await published(me, mine.id);
    expect(first.url.startsWith(`${BASE}/w/`)).toBe(true);
    expect(first.token).toMatch(SHARE_TOKEN_PATTERN);
    // Адрес не раскрывает ни работу, ни автора.
    expect(first.url).not.toContain(mine.id);
    expect(first.url).not.toContain(me.user.id);

    const again = await published(me, mine.id);
    expect(again.url).toBe(first.url);
    expect(await status(me, mine.id)).toEqual({ publishable: true, reason: null, url: first.url });
  });

  it("страница: оригинал в полном качестве, без промпта, модели и данных автора, закрыта от поисковиков, с превью для мессенджеров", async () => {
    const me = await loginAs(testDb.current.db, { name: "Анна Автор" });
    const mine = await work(me.user.id);
    const { path, token } = await published(me, mine.id);

    const page = await app.request(path);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(page.headers.get("x-robots-tag")).toMatch(/noindex/);
    const html = await page.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow"/>');
    expect(html).toContain(`src="/w/${token}/file"`);
    expect(html).toContain(`<meta property="og:image" content="${BASE}/w/${token}/og.jpg"/>`);
    expect(html).toContain(`<meta property="og:url" content="${BASE}/w/${token}"/>`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image"/>');
    expect(html).toMatch(/data-testid="share-made-in">.*InkoCreator<\/a>/);
    expect(html).toContain(`href="${BASE}/"`);
    for (const secret of [PROMPT, "gpt-image", "Flare", me.user.email, me.user.id, "Анна", mine.id, mine.originalKey]) expect(html).not.toContain(secret);
    // Без приложения студии: ни скриптов сборки, ни запросов к API.
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toContain("/api/");

    const file = await app.request(`/w/${token}/file`);
    expect(file.status).toBe(200);
    expect(file.headers.get("x-robots-tag")).toMatch(/noindex/);
    expect(file.headers.get("cache-control")).toMatch(/no-cache/);
    const original = (await readFile(deps.config, mine.originalKey))!.data;
    expect(Buffer.from(await file.arrayBuffer()).equals(original)).toBe(true);
    // Тот же файл повторно — 304 по ETag, без повторной передачи.
    const again = await app.request(`/w/${token}/file`, { headers: { "if-none-match": file.headers.get("etag")! } });
    expect(again.status).toBe(304);

    const og = await app.request(`/w/${token}/og.jpg`);
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toBe("image/jpeg");
    expect(og.headers.get("cache-control")).toMatch(/no-cache/);
    const ogBytes = Buffer.from(await og.arrayBuffer());
    expect((await sharp(ogBytes).metadata()).format).toBe("jpeg");
    // Повтор — та же готовая картинка; с меткой версии — 304 без тела.
    expect(Buffer.from(await (await app.request(`/w/${token}/og.jpg`)).arrayBuffer()).equals(ogBytes)).toBe(true);
    const ogAgain = await app.request(`/w/${token}/og.jpg`, { headers: { "if-none-match": og.headers.get("etag")! } });
    expect(ogAgain.status).toBe(304);
    // Готовая картинка в памяти не переживает снятие: сверка с публикацией — на каждый запрос.
    expect((await unpublish(me, mine.id)).status).toBe(204);
    expect((await app.request(`/w/${token}/og.jpg`)).status).toBe(404);
    expect((await app.request(`/w/${token}/og.jpg`, { headers: { "if-none-match": og.headers.get("etag")! } })).status).toBe(404);
  });

  it("видео: плеер с оригинальным файлом, кадр для превью в мессенджерах; файл отдаётся кусками", async () => {
    const me = await loginAs(testDb.current.db);
    const clip = await videoWork(me.user.id);
    const { path, token } = await published(me, clip.id);
    const html = await (await app.request(path)).text();
    expect(html).toMatch(new RegExp(`<video[^>]+src="/w/${token}/file"`));
    expect(html).toMatch(new RegExp(`<video[^>]+poster="/w/${token}/preview"`));
    expect(html).toContain(`<meta property="og:image" content="${BASE}/w/${token}/og.jpg"/>`);
    expect(html).toContain(`<meta property="og:video" content="${BASE}/w/${token}/file"/>`);
    const part = await app.request(`/w/${token}/file`, { headers: { range: "bytes=0-99" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-type")).toBe("video/mp4");
    expect(Buffer.from(await part.arrayBuffer()).equals(TINY_VIDEO.subarray(0, 100))).toBe(true);
    const og = await app.request(`/w/${token}/og.jpg`);
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toBe("image/jpeg");
  });

  it("снять с публикации → страница и файлы сразу 404; новая публикация — новая ссылка, старая не оживает", async () => {
    const me = await loginAs(testDb.current.db);
    const mine = await work(me.user.id);
    const first = await published(me, mine.id);
    expect((await unpublish(me, mine.id)).status).toBe(204);
    for (const path of [first.path, `${first.path}/file`, `${first.path}/og.jpg`]) {
      const response = await app.request(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toMatch(/noindex/);
    }
    expect(await status(me, mine.id)).toEqual({ publishable: true, reason: null, url: null });
    // Повторное снятие ничего не ломает.
    expect((await unpublish(me, mine.id)).status).toBe(204);

    const second = await published(me, mine.id);
    expect(second.token).not.toBe(first.token);
    expect((await app.request(second.path)).status).toBe(200);
    expect((await app.request(first.path)).status).toBe(404);
  });

  it("удалённая работа → страница сразу 404; вернули из корзины — ссылка снова работает; стёртая — публикации нет", async () => {
    const me = await loginAs(testDb.current.db);
    const mine = await work(me.user.id);
    const { path } = await published(me, mine.id);
    expect((await app.request(`/api/results/${mine.id}`, { method: "DELETE", headers: me.headers })).status).toBe(200);
    expect((await app.request(path)).status).toBe(404);
    expect((await app.request(`${path}/file`)).status).toBe(404);
    expect((await app.request(`/api/results/${mine.id}/restore`, { method: "POST", headers: me.headers })).status).toBe(200);
    expect((await app.request(path)).status).toBe(200);
    // Стирание строки работы уносит публикацию (каскад), а не падает на ссылке.
    await testDb.current.db.delete(results).where(eq(results.id, mine.id));
    expect(await testDb.current.db.select().from(workShares).where(eq(workShares.resultId, mine.id))).toEqual([]);
    expect((await app.request(path)).status).toBe(404);
  });

  it("неизвестный, кривой или угаданный токен — 404", async () => {
    for (const path of ["/w/AAAAAAAAAAAAAAAAAAAAAA", "/w/short", "/w/%E0%A4%A", "/w/AAAAAAAAAAAAAAAAAAAAAA/file", "/w/AAAAAAAAAAAAAAAAAAAAAA/og.jpg"]) {
      expect((await app.request(path)).status).toBe(404);
    }
    // Мусор в токене (перевод строки, кавычки, кривая кодировка) — 404 на каждом адресе, а не 500 в журнал ошибок.
    for (const garbage of ["abc%0d%0aX:1", "abc%0aLocation:%20https://evil.test", "%22%3E%3Cscript%3E", "%E0%A4%A", "..%2F..%2Fapi"]) {
      for (const tail of ["", "/", "/file", "/preview", "/og.jpg"]) {
        const response = await app.request(`/w/${garbage}${tail}`);
        expect(response.status, `/w/${garbage}${tail}`).toBe(404);
        expect(response.headers.get("location")).toBeNull();
      }
    }
    // Правильный токен с косой чертой в конце — на адрес без неё.
    const slash = await app.request("/w/AAAAAAAAAAAAAAAAAAAAAA/");
    expect(slash.status).toBe(301);
    expect(slash.headers.get("location")).toBe("/w/AAAAAAAAAAAAAAAAAAAAAA");
  });

  it("чужая работа: ни узнать, ни опубликовать, ни снять", async () => {
    const owner = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const theirs = await work(owner.user.id);
    expect((await app.request(shareUrl(theirs.id), { headers: stranger.headers })).status).toBe(404);
    expect((await publish(stranger, theirs.id)).status).toBe(404);
    const { path } = await published(owner, theirs.id);
    expect((await unpublish(stranger, theirs.id)).status).toBe(404);
    expect((await app.request(path)).status).toBe(200);
    expect((await app.request(shareUrl(theirs.id))).status).toBe(401);
  });

  it("не готовая работа — нельзя, с причиной", async () => {
    const me = await loginAs(testDb.current.db);
    const pending = await work(me.user.id, { patch: { status: "pending" } });
    expect(await status(me, pending.id)).toEqual({ publishable: false, reason: SHARE_NOT_READY, url: null });
    const refused = await publish(me, pending.id);
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { message: string }).message).toBe(SHARE_NOT_READY);
  });

  it("публичные ссылки заблокированного или просроченного клиента сразу отвечают 404 (страница и файлы)", async () => {
    const me = await loginAs(testDb.current.db);
    const mine = await work(me.user.id);
    const { path } = await published(me, mine.id);
    const endpoints = [path, `${path}/file`, `${path}/preview`, `${path}/og.jpg`];

    for (const url of endpoints) expect((await app.request(url)).status, url).toBe(200);

    // Блокировка владельца → 404 на всех публичных адресах
    await testDb.current.db.update(users).set({ access: "blocked" }).where(eq(users.id, me.user.id));
    for (const url of endpoints) expect((await app.request(url)).status, `blocked ${url}`).toBe(404);

    // Разблокировка, но истёкший срок доступа → 404
    const past = new Date(Date.now() - 60_000);
    await testDb.current.db.update(users).set({ access: "active", accessUntil: past }).where(eq(users.id, me.user.id));
    for (const url of endpoints) expect((await app.request(url)).status, `expired ${url}`).toBe(404);

    // Снятие срока → снова 200
    await testDb.current.db.update(users).set({ accessUntil: null }).where(eq(users.id, me.user.id));
    for (const url of endpoints) expect((await app.request(url)).status, `reopened ${url}`).toBe(200);
  });
});

describe("что можно публиковать", () => {
  const expectPublishable = async (session: Session, resultId: string) => {
    expect(await status(session, resultId)).toMatchObject({ publishable: true, reason: null });
    expect((await publish(session, resultId)).status).toBe(200);
  };
  const expectRefused = async (session: Session, resultId: string) => {
    expect(await status(session, resultId)).toEqual({ publishable: false, reason: SHARE_NOT_FROM_STUDIO, url: null });
    const refused = await publish(session, resultId);
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { message: string }).message).toBe(SHARE_NOT_FROM_STUDIO);
    expect(await testDb.current.db.select().from(workShares).where(eq(workShares.resultId, resultId))).toEqual([]);
  };

  it("генерация с загруженным референсом и правки генерации по цепочке — можно", async () => {
    const me = await loginAs(testDb.current.db);
    const photo = await upload(me);
    const generated = await work(me.user.id, { referenceIds: [photo] });
    await expectPublishable(me, generated.id);
    const cropped = await work(me.user.id, { modelId: CROP_MODEL_ID, sourceResultId: generated.id });
    const colored = await work(me.user.id, { modelId: COLOR_MODEL_ID, sourceResultId: cropped.id });
    const layered = await work(me.user.id, { modelId: LAYERS_MODEL_ID, sourceResultId: colored.id });
    for (const derived of [cropped, colored, layered]) await expectPublishable(me, derived.id);
    // Карта персонажа из своих работ.
    const sheet = await work(me.user.id, {
      modelId: CHARACTER_SHEET_MODEL_ID,
      referenceIds: [await referenceOfResult(me.user.id, generated.id), await referenceOfResult(me.user.id, cropped.id)],
    });
    await expectPublishable(me, sheet.id);
  });

  it("загрузка и правки загрузки без генерации — нельзя, сервер отказывает с понятной причиной", async () => {
    const me = await loginAs(testDb.current.db);
    const photo = await upload(me);
    const generated = await work(me.user.id);
    const cropped = await work(me.user.id, { modelId: CROP_MODEL_ID, referenceIds: [photo] });
    const colored = await work(me.user.id, { modelId: COLOR_MODEL_ID, sourceResultId: cropped.id });
    const mixedSheet = await work(me.user.id, { modelId: CHARACTER_SHEET_MODEL_ID, referenceIds: [await referenceOfResult(me.user.id, generated.id), photo] });
    const orphan = await work(me.user.id, { modelId: CROP_MODEL_ID });
    for (const refused of [cropped, colored, mixedSheet, orphan]) await expectRefused(me, refused.id);
  });

  it("ромбовидный граф правок (DAG) проверяется с мемоизацией без экспоненциального числа запросов к БД", async () => {
    const me = await loginAs(testDb.current.db);
    let left = await work(me.user.id);
    let right = await work(me.user.id);
    // 6 уровней ромба: без мемоизации обход делает 2^7 - 1 = 127 посещений (> 250 SELECT), с мемоизацией — 14 узлов (< 35 SELECT).
    for (let level = 0; level < 6; level += 1) {
      const refL = await referenceOfResult(me.user.id, left.id);
      const refR = await referenceOfResult(me.user.id, right.id);
      const nextLeft = await work(me.user.id, { modelId: CHARACTER_SHEET_MODEL_ID, referenceIds: [refL, refR] });
      const nextRight = await work(me.user.id, { modelId: CHARACTER_SHEET_MODEL_ID, referenceIds: [refL, refR] });
      left = nextLeft;
      right = nextRight;
    }
    const selectSpy = vi.spyOn(testDb.current.db, "select");
    try {
      expect(await madeInStudio(testDb.current.db, left.id)).toBe(true);
      expect(selectSpy.mock.calls.length).toBeLessThan(40);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("madeInStudio не травит memo значением false при отсечке по MAX_DEPTH", async () => {
    const me = await loginAs(testDb.current.db);
    const root = await work(me.user.id);
    const derived = await work(me.user.id, { modelId: CROP_MODEL_ID, sourceResultId: root.id });

    const memo = new Map<string, boolean | "visiting">();
    // На глубине 32 шаг к родителю (depth = 33 > MAX_DEPTH) даёт отсечку — false не должен кэшироваться в memo.
    expect(await madeInStudio(testDb.current.db, derived.id, 32, memo)).toBe(false);
    // Повторный заход по более короткому пути с тем же memo обязан увидеть true!
    expect(await madeInStudio(testDb.current.db, derived.id, 0, memo)).toBe(true);
  });
});

describe("админ снимает публикации", () => {
  it("видит действующие публикации и снимает любую; не админу — нельзя", async () => {
    const author = await loginAs(testDb.current.db);
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const mine = await work(author.user.id);
    const { url, path, token } = await published(author, mine.id);

    expect((await app.request("/api/admin/shares", { headers: author.headers })).status).toBe(403);
    expect((await app.request(`/api/admin/shares/${token}`, { method: "DELETE", headers: author.headers })).status).toBe(403);

    const list = adminShareListSchema.parse(await (await app.request("/api/admin/shares", { headers: boss.headers })).json());
    const row = list.shares.find((share) => share.token === token);
    expect(row).toMatchObject({ url, kind: "image", authorId: author.user.id, authorEmail: author.user.email });
    expect(row!.thumbUrl).toMatch(/^\/files\//);

    expect((await app.request(`/api/admin/shares/${token}`, { method: "DELETE", headers: boss.headers })).status).toBe(204);
    expect((await app.request(path)).status).toBe(404);
    const after = adminShareListSchema.parse(await (await app.request("/api/admin/shares", { headers: boss.headers })).json());
    expect(after.shares.some((share) => share.token === token)).toBe(false);
    const [stored] = await testDb.current.db.select().from(workShares).where(eq(workShares.token, token));
    expect(stored).toMatchObject({ unpublishedBy: "admin" });
    expect(await status(author, mine.id)).toMatchObject({ url: null });
    // Снятой или неизвестной — 404.
    expect((await app.request(`/api/admin/shares/${token}`, { method: "DELETE", headers: boss.headers })).status).toBe(404);
  });

  it("удалённая пользователем в корзину работа не попадает в /api/admin/shares, а после возврата снова видна", async () => {
    const author = await loginAs(testDb.current.db);
    const boss = await loginAs(testDb.current.db, { role: "admin" });
    const mine = await work(author.user.id);
    const { token } = await published(author, mine.id);

    expect((await app.request(`/api/results/${mine.id}`, { method: "DELETE", headers: author.headers })).status).toBe(200);
    const whileDeleted = adminShareListSchema.parse(await (await app.request("/api/admin/shares", { headers: boss.headers })).json());
    expect(whileDeleted.shares.some((s) => s.token === token)).toBe(false);

    expect((await app.request(`/api/results/${mine.id}/restore`, { method: "POST", headers: author.headers })).status).toBe(200);
    const afterRestore = adminShareListSchema.parse(await (await app.request("/api/admin/shares", { headers: boss.headers })).json());
    expect(afterRestore.shares.some((s) => s.token === token)).toBe(true);
  });
});

describe("поисковики", () => {
  it("robots.txt закрывает /w/ для всех, кроме ботов превью мессенджеров", () => {
    const robots = readFileSync("public/robots.txt", "utf8");
    expect(robots).toMatch(/User-agent: \*\s+Disallow: \/w\//);
    for (const bot of ["TelegramBot", "facebookexternalhit", "Twitterbot", "WhatsApp", "vkShare"]) {
      expect(robots).toMatch(new RegExp(`User-agent: ${bot}[\\s\\S]*?Allow: /w/`));
    }
  });
});
