import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { referenceSchema } from "@shared/api/references";
import { createTestApp } from "../helpers/app";
import { jsonRequest } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// GET /api/references/:id/image — фото референса крупно (панель промпта, окно «Загруженные»): перенаправление на
// постоянную ссылку студии на файл, а не на миниатюру. Файл по ней открывает только владелец: img шлёт его cookie. Чужое и несуществующее — 404.

const testDb = useTestDatabase();

const photo = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#48a" } }).png().toBuffer();

async function setup() {
  const db = testDb.current.db;
  const { app } = createTestApp(db);
  const me = await loginAs(db, { balance: 1000 });
  const other = await loginAs(db, { balance: 1000 });
  async function upload(data: Buffer) {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(data)], "photo.png", { type: "image/png" }));
    const response = await app.request("/api/references", { method: "POST", headers: me.headers, body: form });
    expect([200, 201]).toContain(response.status);
    return referenceSchema.parse(await response.json());
  }
  const image = (id: string, headers = me.headers) => app.request(`/api/references/${id}/image`, { headers });
  return { app, me, other, upload, image };
}

describe("GET /api/references/:id/image", () => {
  it("своё фото — перенаправление на сам файл, крупнее миниатюры", async () => {
    const t = await setup();
    const reference = await t.upload(await photo(1200, 800));
    const response = await t.image(reference.id);
    expect(response.status).toBe(302);
    const location = response.headers.get("location")!;
    expect(location).toMatch(/^\/files\//);
    expect(location).not.toBe(reference.thumbUrl);
    expect((await t.app.request(location)).status).toBe(404);
    expect((await t.app.request(location, { headers: t.other.headers })).status).toBe(404);
    const file = await t.app.request(location, { headers: t.me.headers });
    expect(file.status).toBe(200);
    const meta = await sharp(Buffer.from(await file.arrayBuffer())).metadata();
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(800);
  });

  it("убранное из «Загруженных» тоже открывается: оно ещё может стоять в панели промпта", async () => {
    const t = await setup();
    const reference = await t.upload(await photo(600, 600));
    expect((await t.app.request("/api/references/remove", jsonRequest(t.me.headers, { ids: [reference.id] }))).status).toBe(200);
    expect((await t.image(reference.id)).status).toBe(302);
  });

  it("чужое, несуществующее и неверный id — 404", async () => {
    const t = await setup();
    const reference = await t.upload(await photo(300, 300));
    expect((await t.image(reference.id, t.other.headers)).status).toBe(404);
    expect((await t.image(crypto.randomUUID())).status).toBe(404);
    expect((await t.image("not-a-uuid")).status).toBe(404);
  });
});
