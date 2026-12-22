import { describe, expect, it } from "vitest";
import { connectDatabase } from "@server/db/client";
import { createLifecycle } from "@server/http/lifecycle";
import { videoCatalog } from "@shared/video-models";
import { createTestApp } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

const testDb = useTestDatabase();

describe("GET /api/health", () => {
  it("отвечает ok, когда база доступна", async () => {
    const { app } = createTestApp(testDb.current.db);
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, db: "ok", status: "ready" });
  });

  it("копия уходит (SIGTERM при выкладке) — 503 draining, а остальные запросы она ещё обслуживает", async () => {
    const lifecycle = createLifecycle();
    const { app } = createTestApp(testDb.current.db, { lifecycle });
    const session = await loginAs(testDb.current.db);
    lifecycle.startDraining();
    const response = await app.request("/api/health");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, db: "ok", status: "draining" });
    expect((await app.request("/api/bootstrap", { headers: session.headers })).status).toBe(200);
  });

  it("отвечает 503, когда база недоступна", async () => {
    const broken = connectDatabase("postgres://nobody:nothing@127.0.0.1:1/none", { max: 1 });
    const { app } = createTestApp(broken.db);
    const response = await app.request("/api/health");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, db: "error", status: "ready" });
    await broken.close();
  });
});

describe("общие ответы", () => {
  it("неизвестный адрес API — 404 в формате ошибки", async () => {
    const { app } = createTestApp(testDb.current.db);
    const response = await app.request("/api/nothing-here");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
  });
});

describe("GET /api/bootstrap", () => {
  it("без сессии — 401 unauthenticated", async () => {
    const { app } = createTestApp(testDb.current.db);
    const response = await app.request("/api/bootstrap");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "unauthenticated" });
  });

  it("с тестовой сессией отдаёт пользователя и заглушки ещё не готовых частей", async () => {
    const { app } = createTestApp(testDb.current.db);
    const session = await loginAs(testDb.current.db, { role: "admin" });
    const response = await app.request("/api/bootstrap", { headers: session.headers });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user).toMatchObject({ id: session.user.id, email: session.user.email, role: "admin" });
    expect(typeof body.balance).toBe("number");
    expect(body.catalog).toMatchObject({ markup: 1, models: expect.any(Array) });
    expect(body.catalog.video.priceVersion).toMatch(/^video-/);
    expect(body.catalog.video.models.map((model: { id: string }) => model.id)).toEqual(videoCatalog.map((m) => m.id));
    expect(body.feed).toMatchObject({ items: expect.any(Array) });
    expect(body.limits.maxReferenceBytes).toBe(20 * 1024 * 1024);
  });
});
