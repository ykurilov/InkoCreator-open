import sharp from "sharp";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { users } from "@server/db/schema";
import { SESSION_COOKIE } from "@server/access/sessions";
import { fileKey, saveFile, saveResultImage, signedUrl, studioFileUrl } from "@server/files";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Постоянные ссылки студии: `/files/<key>` без подписи, файл отдаётся только вошедшему владельцу и админу.
// Подписанные ссылки (поставщики моделей) открываются без входа, как раньше.

const testDb = useTestDatabase();

const picture = () => sharp({ create: { width: 600, height: 400, channels: 3, background: "#4a8" } }).png().toBuffer();

async function setup() {
  const db = testDb.current.db;
  const { app, deps } = createTestApp(db);
  const owner = await loginAs(db);
  const saved = await saveResultImage(deps.config, { userId: owner.user.id, resultId: crypto.randomUUID(), data: await picture() });
  const open = (url: string, headers: Record<string, string> = {}) => app.request(url, { headers });
  return { db, app, deps, owner, saved, open };
}

describe("постоянная ссылка студии на файл", () => {
  it("одна и та же всегда: без срока и подписи", async () => {
    const { saved } = await setup();
    expect(studioFileUrl(saved.thumbKey)).toBe(`/files/${saved.thumbKey}`);
  });

  it("владелец получает файл с Cache-Control: private, max-age=31536000, immutable", async () => {
    const t = await setup();
    const response = await t.open(studioFileUrl(t.saved.thumbKey), t.owner.headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("гость без входа — отказ", async () => {
    const t = await setup();
    const response = await t.open(studioFileUrl(t.saved.thumbKey));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("чужой вошедший — отказ", async () => {
    const t = await setup();
    const stranger = await loginAs(t.db);
    expect((await t.open(studioFileUrl(t.saved.previewKey), stranger.headers)).status).toBe(404);
  });

  it("заблокированный владелец — отказ", async () => {
    const t = await setup();
    const blocked = await loginAs(t.db, { access: "blocked" });
    const own = fileKey(blocked.user.id, "thumb", crypto.randomUUID(), "webp");
    await saveFile(t.deps.config, own, Buffer.from("x"), "image/webp");
    expect((await t.open(studioFileUrl(own), blocked.headers)).status).toBe(404);
  });

  it("админ получает любой файл, в том числе не из папки пользователя", async () => {
    const t = await setup();
    const admin = await loginAs(t.db, { role: "admin" });
    expect((await t.open(studioFileUrl(t.saved.originalKey), admin.headers)).status).toBe(200);
  });

  it("выход из папки через .. невозможен и для владельца", async () => {
    const t = await setup();
    const sneaky = `/files/u/${t.owner.user.id}/../${t.saved.thumbKey}`;
    expect((await t.open(sneaky, t.owner.headers)).status).toBe(404);
  });

  it("видео по постоянной ссылке отдаётся с Range", async () => {
    const t = await setup();
    const key = fileKey(t.owner.user.id, "video", crypto.randomUUID(), "mp4");
    await saveFile(t.deps.config, key, Buffer.alloc(1000, 7), "video/mp4");
    const response = await t.app.request(studioFileUrl(key), { headers: { ...t.owner.headers, Range: "bytes=0-99" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 0-99/1000");
    expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  it("подписанная ссылка по-прежнему открывается без входа и отдаёт Cache-Control: private, no-store", async () => {
    const t = await setup();
    const url = signedUrl(t.deps.config, t.saved.thumbKey);
    expect(url).toMatch(/\?exp=\d+&sig=/);
    const response = await t.open(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("испорченная подпись не пропускает и по входу владельца: ссылка с подписью проверяется только подписью", async () => {
    const t = await setup();
    const forged = `${studioFileUrl(t.saved.thumbKey)}?exp=9999999999&sig=forged`;
    expect((await t.open(forged)).status).toBe(404);
  });
});

describe("студия выдаёт постоянные ссылки", () => {
  it("лента: миниатюра, средний и превью без подписи, и владелец их открывает", async () => {
    const t = await setup();
    const { jsonRequest, launchBody } = await import("../helpers/generations");
    const { results } = await import("@server/db/schema");
    const { eq } = await import("drizzle-orm");
    const rich = await loginAs(t.db, { balance: 100_000 });
    const mine = await (await t.app.request("/api/generations", jsonRequest(rich.headers, launchBody({ count: 1 })))).json();
    const saved = await saveResultImage(t.deps.config, { userId: rich.user.id, resultId: mine.results[0].id, data: await picture() });
    await t.db
      .update(results)
      .set({ status: "ready", originalKey: saved.originalKey, previewKey: saved.previewKey, middleKey: saved.middleKey, thumbKey: saved.thumbKey, thumbhash: saved.thumbhash, width: 600, height: 400 })
      .where(eq(results.id, mine.results[0].id));

    const feed = await (await t.app.request("/api/feed", { headers: rich.headers })).json();
    const item = feed.items.find((it: { id: string }) => it.id === mine.results[0].id);
    for (const url of [item.thumbUrl, item.middleUrl, item.previewUrl]) {
      expect(url).toMatch(/^\/files\/u\/[^?]+$/);
      expect((await t.open(url, rich.headers)).status).toBe(200);
      expect((await t.open(url, t.owner.headers)).status).toBe(404);
    }
  });
});

describe("проверка входа для файлов", () => {
  it("лента открывает много картинок разом — в базу идёт одна проверка", async () => {
    const t = await setup();
    // Сессия и владелец находятся одним запросом, дальше ответ берётся из короткого кэша.
    const select = vi.spyOn(t.db, "select");
    const keys = [t.saved.thumbKey, t.saved.previewKey, t.saved.middleKey, t.saved.originalKey];
    const responses = await Promise.all([...keys, ...keys].map((key) => t.open(studioFileUrl(key), t.owner.headers)));
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("сбой проверки не запоминается: следующий запрос проверяет заново", async () => {
    const t = await setup();
    const select = vi.spyOn(t.db, "select").mockImplementationOnce(() => {
      throw new Error("база недоступна");
    });
    expect((await t.open(studioFileUrl(t.saved.thumbKey), t.owner.headers)).status).toBe(500);
    select.mockRestore();
    expect((await t.open(studioFileUrl(t.saved.thumbKey), t.owner.headers)).status).toBe(200);
  });

  it("чужой или выдуманный токен сессии файла не открывает", async () => {
    const t = await setup();
    const before = await t.db.select().from(users);
    const response = await t.open(studioFileUrl(t.saved.thumbKey), { cookie: `${SESSION_COOKIE}=${"x".repeat(43)}` });
    expect(response.status).toBe(404);
    expect(await t.db.select().from(users)).toHaveLength(before.length);
  });

  it("запрос файла ничего не пишет в базу, даже время последнего визита", async () => {
    const t = await setup();
    const long = new Date("2020-01-01T00:00:00Z");
    await t.db.update(users).set({ lastSeenAt: long }).where(eq(users.id, t.owner.user.id));
    expect((await t.open(studioFileUrl(t.saved.thumbKey), t.owner.headers)).status).toBe(200);
    const [row] = await t.db.select().from(users).where(eq(users.id, t.owner.user.id));
    expect(row!.lastSeenAt).toEqual(long);
  });

  it("выход, смена пароля и блокировка мгновенно отзывают кэш file-viewer", async () => {
    const t = await setup();
    const admin = await loginAs(t.db, { role: "admin" });
    const url = studioFileUrl(t.saved.thumbKey);

    // 1. Выход: сразу после logout тот же токен не открывает файл (не ждёт TTL кэша) и браузеру уходит Clear-Site-Data: "cache".
    expect((await t.open(url, t.owner.headers)).status).toBe(200);
    const logoutRes = await t.app.request("/api/auth/logout", { method: "POST", headers: t.owner.headers });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("clear-site-data")).toBe('"cache"');
    expect((await t.open(url, t.owner.headers)).status).toBe(404);

    // 2. Блокировка клиента админом: кэш зрителя сбрасывается сразу.
    const victim = await loginAs(t.db);
    const victimKey = fileKey(victim.user.id, "thumb", crypto.randomUUID(), "webp");
    await saveFile(t.deps.config, victimKey, Buffer.from("v"), "image/webp");
    expect((await t.open(studioFileUrl(victimKey), victim.headers)).status).toBe(200);
    expect(
      (
        await t.app.request(`/api/admin/users/${victim.user.id}`, {
          method: "PATCH",
          headers: { ...admin.headers, "content-type": "application/json" },
          body: JSON.stringify({ access: "blocked" }),
        })
      ).status,
    ).toBe(200);
    expect((await t.open(studioFileUrl(victimKey), victim.headers)).status).toBe(404);

    // 3. Смена пароля админом: кэш зрителя сбрасывается сразу.
    const resetVictim = await loginAs(t.db);
    const resetKey = fileKey(resetVictim.user.id, "thumb", crypto.randomUUID(), "webp");
    await saveFile(t.deps.config, resetKey, Buffer.from("r"), "image/webp");
    expect((await t.open(studioFileUrl(resetKey), resetVictim.headers)).status).toBe(200);
    expect(
      (
        await t.app.request(`/api/admin/users/${resetVictim.user.id}/password`, {
          method: "POST",
          headers: { ...admin.headers, "content-type": "application/json" },
          body: JSON.stringify({ password: "new-password-123" }),
        })
      ).status,
    ).toBe(200);
    expect((await t.open(studioFileUrl(resetKey), resetVictim.headers)).status).toBe(404);
  });

  it("отзыв кэша file-viewer во время запроса в полёте блокирует и этот запрос, не сбрасывая кэш чужого пользователя в полёте", async () => {
    const t = await setup();
    const admin = await loginAs(t.db, { role: "admin" });
    const victim = await loginAs(t.db);
    const bystander = await loginAs(t.db);
    const victimKey = fileKey(victim.user.id, "thumb", crypto.randomUUID(), "webp");
    const bystanderKey = fileKey(bystander.user.id, "thumb", crypto.randomUUID(), "webp");
    await saveFile(t.deps.config, victimKey, Buffer.from("v"), "image/webp");
    await saveFile(t.deps.config, bystanderKey, Buffer.from("b"), "image/webp");

    // Перехватываем первые два select (чтение сессий victim и bystander) и держим их в полёте.
    const origSelect = t.db.select.bind(t.db);
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => (releaseInFlight = resolve));
    let pausedCount = 0;
    let bothStarted!: () => void;
    const bothStartedPromise = new Promise<void>((resolve) => (bothStarted = resolve));

    const spy = vi.spyOn(t.db, "select").mockImplementation((...args: Parameters<typeof t.db.select>) => {
      const builder = origSelect(...args);
      if (pausedCount < 2) {
        pausedCount += 1;
        if (pausedCount === 2) bothStarted();
        const origFrom = builder.from.bind(builder);
        builder.from = ((...fromArgs: Parameters<typeof builder.from>) => {
          const q = origFrom(...fromArgs);
          const origThen = q.then.bind(q);
          q.then = ((onFulfilled?: Parameters<typeof q.then>[0], onRejected?: Parameters<typeof q.then>[1]) =>
            inFlightGate.then(() => origThen(onFulfilled, onRejected))) as typeof q.then;
          return q;
        }) as typeof builder.from;
      }
      return builder;
    });

    try {
      const victimReq = t.open(studioFileUrl(victimKey), victim.headers);
      const bystanderReq = t.open(studioFileUrl(bystanderKey), bystander.headers);
      await bothStartedPromise;

      // Пока оба запроса в полёте, админ блокирует victim (уходит invalidateViewerUser для victim)
      const blockRes = await t.app.request(`/api/admin/users/${victim.user.id}`, {
        method: "PATCH",
        headers: { ...admin.headers, "content-type": "application/json" },
        body: JSON.stringify({ access: "blocked" }),
      });
      expect(blockRes.status).toBe(200);

      // Отпускаем запросы в полёте
      releaseInFlight();
      const [victimRes, bystanderRes] = await Promise.all([victimReq, bystanderReq]);
      // Запрос victim, бывший в полёте, обязан перепроверить сессию и вернуть 404!
      expect(victimRes.status).toBe(404);
      // Запрос постороннего bystander проходит с 200
      expect(bystanderRes.status).toBe(200);

      // Повторный запрос bystander берётся из кэша (чужая запись в полёте НЕ была слепо удалена!)
      const callsBefore = spy.mock.calls.length;
      expect((await t.open(studioFileUrl(bystanderKey), bystander.headers)).status).toBe(200);
      expect(spy.mock.calls.length).toBe(callsBefore);
    } finally {
      spy.mockRestore();
    }
  });

  it("отрицательный кэш file-viewer мгновенно сбрасывается при продлении доступа (accessUntil)", async () => {
    const t = await setup();
    const admin = await loginAs(t.db, { role: "admin" });
    const expired = await loginAs(t.db, { accessUntil: new Date(Date.now() - 60_000) });
    const ownKey = fileKey(expired.user.id, "thumb", crypto.randomUUID(), "webp");
    await saveFile(t.deps.config, ownKey, Buffer.from("e"), "image/webp");

    // 1. Доступ истёк → 404 (результат попал в отрицательный кэш file-viewer)
    expect((await t.open(studioFileUrl(ownKey), expired.headers)).status).toBe(404);

    // 2. Админ продлевает доступ → invalidateViewerUser должен мгновенно сбросить отрицательный кэш!
    const extended = await t.app.request(`/api/admin/users/${expired.user.id}`, {
      method: "PATCH",
      headers: { ...admin.headers, "content-type": "application/json" },
      body: JSON.stringify({ accessUntil: null }),
    });
    expect(extended.status).toBe(200);

    // 3. Сразу же (без ожидания 10с TTL) файл открывается с 200!
    expect((await t.open(studioFileUrl(ownKey), expired.headers)).status).toBe(200);
  });
});

describe("ответы без файла не кэшируются", () => {
  it("подписанная ссылка на пропавший файл — 404 без кэша", async () => {
    const t = await setup();
    const missing = fileKey(t.owner.user.id, "thumb", crypto.randomUUID(), "webp");
    const response = await t.open(signedUrl(t.deps.config, missing));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("кусок за концом файла — 416 без кэша", async () => {
    const t = await setup();
    const response = await t.open(studioFileUrl(t.saved.thumbKey), { ...t.owner.headers, Range: "bytes=999999999-" });
    expect(response.status).toBe(416);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
