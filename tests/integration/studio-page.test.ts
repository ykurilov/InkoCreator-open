import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createApp } from "@server/app";
import { users } from "@server/db/schema";
import { mountStudioPage, type StudioPageHooks } from "@server/http/studio-page";
import { INLINE_BOOTSTRAP_ID } from "@shared/inline-bootstrap";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

/** Как собранный dist/index.html: предзагрузка стартового ответа и модульный скрипт в head. */
const HTML = `<!doctype html>
<html lang="ru">
  <head>
    <title>InkoCreator · Студия</title>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
    <link rel="preload" href="/api/bootstrap" as="fetch" crossorigin="use-credentials" />
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

const PRELOAD = /<link rel="preload" href="\/api\/bootstrap"/;
const INLINE = new RegExp(`<script type="application/json" id="${INLINE_BOOTSTRAP_ID}">([\\s\\S]*?)</script>`);

function pageApp(hooks?: StudioPageHooks) {
  const base = createTestApp(testDb.current.db);
  const app = createApp(base.deps, {
    mountStatic: (app, deps) => {
      mountStudioPage(app, deps, HTML, hooks);
      // Как serveStatic: всё, что страница студии не взяла, — обычный index.html.
      app.get("*", (c) => c.html(HTML));
    },
  });
  return { app, deps: base.deps };
}

/** Вошедший пользователь: страница отдаёт ему данные старта без cookie. */
async function returning(options?: Parameters<typeof loginAs>[1]) {
  return loginAs(testDb.current.db, options);
}

/** Сколько мс до первого куска ответа и что в нём. */
async function firstChunk(response: Response, started: number) {
  const reader = response.body!.getReader();
  const { value } = await reader.read();
  return { ms: performance.now() - started, text: new TextDecoder().decode(value), reader };
}

async function readRest(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return rest;
    rest += decoder.decode(value, { stream: true });
  }
}

function inlineOf(html: string): Record<string, unknown> | null {
  const match = INLINE.exec(html);
  return match ? (JSON.parse(match[1]!) as Record<string, unknown>) : null;
}

describe("страница студии со стартовыми данными", () => {
  it("вошедшему отдаёт страницу со стартовым ответом внутри, без кэша и без второго запроса", async () => {
    const { app } = pageApp();
    const me = await returning();
    const response = await app.request("/", { headers: me.headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const html = await response.text();
    expect(html).not.toMatch(PRELOAD);
    const data = inlineOf(html);
    expect(data).not.toBeNull();
    expect((data!.user as { id: string }).id).toBe(me.user.id);
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });

  it("внутри — то же, что отдаёт GET /api/bootstrap", async () => {
    const { app } = pageApp();
    const me = await returning();
    const inline = inlineOf(await (await app.request("/", { headers: me.headers })).text())!;
    const api = (await (await app.request("/api/bootstrap", { headers: me.headers })).json()) as Record<string, unknown>;
    expect(Object.keys(inline).sort()).toEqual(Object.keys(api).sort());
    expect(inline.user).toEqual(api.user);
    expect(inline.catalog).toEqual(api.catalog);
  });

  it("скрипт страницы не ждёт данных: модульный скрипт — async", async () => {
    const { app } = pageApp();
    const me = await returning();
    const html = await (await app.request("/", { headers: me.headers })).text();
    expect(html).toContain('<script type="module" async crossorigin src="/assets/index-abc.js">');
  });

  it("страница с данными не ставит cookie: заголовки уходят раньше старта", async () => {
    const { app } = pageApp();
    const me = await returning();
    const response = await app.request("/", { headers: me.headers });
    await response.text();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("начало страницы не ждёт ни входа, ни базы: первый кусок — сразу, данные — следом", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { app } = pageApp({ beforeStart: () => held });
    const me = await returning();
    const started = performance.now();
    const response = await app.request("/", { headers: me.headers });
    const first = await firstChunk(response, started);
    expect(first.text).toContain("/assets/index-abc.js");
    expect(first.text).not.toContain(INLINE_BOOTSTRAP_ID);
    release();
    expect(inlineOf(first.text + (await readRest(first.reader)))).not.toBeNull();
  });

  it("медленный старт: первый байт не позже обычной страницы, к сроку страница кончается ключом отложенного старта", async () => {
    const plain = pageApp();
    const guestStarted = performance.now();
    await (await plain.app.request("/")).text();
    const plainMs = performance.now() - guestStarted;
    const { app } = pageApp({ beforeStart: () => new Promise((resolve) => setTimeout(resolve, 1_500)), dataDeadlineMs: 200 });
    const me = await returning();
    const started = performance.now();
    const first = await firstChunk(await app.request("/", { headers: me.headers }), started);
    expect(first.ms).toBeLessThan(Math.max(plainMs * 3, 100));
    const html = first.text + (await readRest(first.reader));
    expect(performance.now() - started).toBeLessThan(1_000);
    const parked = inlineOf(html) as { parkedStart: string };
    expect(parked).toEqual({ parkedStart: expect.any(String) });
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
    // Отложенный старт доделывается и до конца теста отдаётся клиенту.
    const joined = await app.request(`/api/bootstrap?start=${encodeURIComponent(parked.parkedStart)}`, { headers: me.headers });
    expect(joined.status).toBe(200);
  });

  it("старт не успел к концу страницы — /api/bootstrap с его ключом отдаёт ответ этого же старта, второй не идёт", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { app } = pageApp({ beforeStart: () => held, dataDeadlineMs: 50 });
    const me = await returning();
    const key = (inlineOf(await (await app.request("/", { headers: me.headers })).text()) as { parkedStart: string }).parkedStart;
    let answered = false;
    const joined = Promise.resolve(app.request(`/api/bootstrap?start=${encodeURIComponent(key)}`, { headers: me.headers })).then((response) => {
      answered = true;
      return response;
    });
    // Свой старт ответил бы сразу (база в тестах быстрая); ответ ждёт старт страницы.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(answered).toBe(false);
    release();
    const response = await joined;
    expect(response.status).toBe(200);
    expect(((await response.json()) as { user: { id: string } }).user.id).toBe(me.user.id);
    // Ключ одноразовый: повтор — обычный свой старт.
    const again = await app.request(`/api/bootstrap?start=${encodeURIComponent(key)}`, { headers: me.headers });
    expect(((await again.json()) as { user: { id: string } }).user.id).toBe(me.user.id);
  });

  it("чужой ключ отложенного старта не отдаёт чужие данные — свой старт", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { app } = pageApp({ beforeStart: () => held, dataDeadlineMs: 50 });
    const owner = await returning();
    const other = await returning();
    const key = (inlineOf(await (await app.request("/", { headers: owner.headers })).text()) as { parkedStart: string }).parkedStart;
    const pending = app.request(`/api/bootstrap?start=${encodeURIComponent(key)}`, { headers: other.headers });
    release();
    const response = await pending;
    expect(((await response.json()) as { user: { id: string } }).user.id).toBe(other.user.id);
  });

  it("сжимает gzip так, что начало не ждёт конца", async () => {
    const { app } = pageApp();
    const me = await returning();
    const response = await app.request("/", { headers: { ...me.headers, "accept-encoding": "gzip, deflate, br" } });
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toMatch(/accept-encoding/i);
    const html = gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8");
    expect(inlineOf(html)).not.toBeNull();
  });

  it("строки пользователя не могут закрыть скрипт и выполнить код", async () => {
    const { app } = pageApp();
    const name = `</script><script>alert(1)</script><!-- & \u2028\u2029`;
    const me = await returning({ name });
    await testDb.current.db.update(users).set({ name }).where(eq(users.id, me.user.id));
    const html = await (await app.request("/", { headers: me.headers })).text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<!--");
    expect(html).not.toContain("\u2028");
    expect((inlineOf(html)!.user as { name: string }).name).toBe(name);
  });

  it("без входа — обычная страница с предзагрузкой", async () => {
    const { app } = pageApp();
    const html = await (await app.request("/")).text();
    expect(html).toMatch(PRELOAD);
    expect(inlineOf(html)).toBeNull();
  });

  it("без доступа к студии — страница без данных: клиент спросит /api/bootstrap и покажет «Доступа нет»", async () => {
    const { app } = pageApp();
    const blocked = await returning({ access: "blocked" });
    const html = await (await app.request("/", { headers: blocked.headers })).text();
    expect(inlineOf(html)).toBeNull();
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });

  it("файлы, API и куски сборки не трогает", async () => {
    const { app } = pageApp();
    const me = await returning();
    for (const path of ["/favicon.svg", "/assets/index-abc.js", "/files/x"]) {
      const html = await (await app.request(path, { headers: me.headers })).text();
      expect(inlineOf(html), path).toBeNull();
    }
  });

  it("экраны студии — со стартовыми данными, открытые страницы и прочие адреса — без", async () => {
    const { app } = pageApp();
    const me = await returning();
    for (const path of ["/r/abc", "/settings", "/settings/admin"]) {
      expect(inlineOf(await (await app.request(path, { headers: me.headers })).text()), path).not.toBeNull();
    }
    for (const path of ["/w/token", "/offer", "/privacy", "/legal", "/something/else"]) {
      expect(inlineOf(await (await app.request(path, { headers: me.headers })).text()), path).toBeNull();
    }
  });

  it("сбой чтения данных — страница без данных, клиент сходит за ними сам", async () => {
    const { app } = pageApp({ beforeStart: () => Promise.reject(new Error("база упала")) });
    const me = await returning();
    const response = await app.request("/", { headers: me.headers });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(inlineOf(html)).toBeNull();
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });
});
