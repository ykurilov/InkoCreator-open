import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppDeps } from "@server/deps";
import { newId } from "@server/db/ids";
import { generations, results, users } from "@server/db/schema";
import type { AppEvent } from "@server/events/types";
import { readFile, saveResultImage } from "@server/files/index";
import { generationDetailsSchema } from "@shared/api/generations";
import { LAYERS_MODEL_ID, svgLayersResponseSchema } from "@shared/api/svg-layers";
import { SVG_LAYERS_MAX_BYTES } from "@shared/svg-layers";
import { SVG_LAYERS_SAVE_LIMITS } from "@server/svg-layers/routes";
import { createTestApp, testConfig } from "../helpers/app";
import { loginAs } from "../helpers/session";
import { useTestDatabase } from "./setup/db";

// Редактор слоёв SVG: POST /api/svg-layers сохраняет правленый SVG своей работы новой работой ленты — бесплатно,
// исходная не меняется. Сервер вычищает файл заново тем же правилом, что браузер: присланному не доверяет.

const testDb = useTestDatabase();
let app: ReturnType<typeof createTestApp>["app"];
let deps: AppDeps;

beforeAll(() => {
  ({ app, deps } = createTestApp(testDb.current.db, { config: testConfig({ databaseUrl: testDb.current.url }) }));
});

type Session = Awaited<ReturnType<typeof loginAs>>;
const SCENE = readFileSync("tests/fixtures/svg/scene.svg");

/** Готовая работа в ленте пользователя с этим файлом. */
async function work(userId: string, data: Buffer, patch: Partial<typeof results.$inferInsert> = {}) {
  const resultId = newId();
  const generationId = newId();
  const saved = await saveResultImage(deps.config, { userId, resultId, data });
  const now = new Date();
  await testDb.current.db.insert(generations).values({
    id: generationId,
    providerTaskId: crypto.randomUUID(),
    userId,
    clientId: crypto.randomUUID(),
    prompt: "лесная сказка по слоям",
    modelId: "nano-banana-3",
    kind: "image",
    params: { kind: "image", resolution: "1K", aspect: "4:3", width: saved.width, height: saved.height },
    count: 1,
    pricePerImage: 250,
    priceTotal: 250,
    priceVersion: "test",
    status: "completed",
    deadlineAt: now,
    createdAt: now,
  });
  await testDb.current.db.insert(results).values({ id: resultId, generationId, userId, variantIndex: 0, kind: "image", status: "ready", ...saved, createdAt: now, readyAt: now, ...patch });
  return { id: resultId, ...saved };
}

const save = (session: Session, sourceResultId: string, svg: string | Buffer, clientId: string = crypto.randomUUID()) =>
  app.request(`/api/svg-layers?sourceResultId=${sourceResultId}&clientId=${clientId}`, {
    method: "POST",
    headers: { ...session.headers, "content-type": "image/svg+xml" },
    body: typeof svg === "string" ? svg : new Uint8Array(svg),
  });

/** Правленая сцена — и с вредным, которое браузер мог бы не вычистить. */
const editedScene = () =>
  SCENE.toString("utf8")
    .replace(`<g id="layer-character" mask="url(#hero-mask)">`, `<g id="layer-character" mask="url(#hero-mask)" transform="translate(40 0)" onclick="alert(1)">`)
    .replace("Лесная сказка", "Зимняя сказка")
    .replace("</svg>", `<script>alert(2)</script><foreignObject><iframe src="https://evil.example"/></foreignObject><image href="https://evil.example/x.png" width="1" height="1"/></svg>`);

const generationOf = async (resultId: string) => {
  const [row] = await testDb.current.db
    .select({ generation: generations, result: results })
    .from(results)
    .innerJoin(generations, eq(generations.id, results.generationId))
    .where(eq(results.id, resultId));
  return row!;
};

describe("сохранить слои: POST /api/svg-layers", () => {
  it("своя SVG-работа → новая работа ленты из вычищенного файла, бесплатно, живым событием; исходная цела", async () => {
    const me = await loginAs(testDb.current.db, { balance: 300 });
    const source = await work(me.user.id, SCENE);
    const events: AppEvent[] = [];
    const stop = deps.bus.subscribe(me.user.id, (event) => events.push(event));
    const response = await save(me, source.id, editedScene());
    stop();
    expect(response.status).toBe(201);
    const { result } = svgLayersResponseSchema.parse(await response.json());
    expect(result).toMatchObject({ kind: "image", status: "ready", width: 1024, height: 768, modelId: LAYERS_MODEL_ID });
    if (result.kind !== "image" || !result.svgUrl) throw new Error("ждали SVG-работу");
    const svgUrl = new URL(result.svgUrl, "http://localhost");

    const { generation, result: row } = await generationOf(result.id);
    expect(generation).toMatchObject({ modelId: LAYERS_MODEL_ID, priceTotal: 0, status: "completed", sourceResultId: source.id });
    const [user] = await testDb.current.db.select().from(users).where(eq(users.id, me.user.id));
    expect(user!.balance).toBe(300);

    expect(row.originalKey).toMatch(/\.svg$/);
    const file = (await readFile(deps.config, row.originalKey!))!.data.toString("utf8");
    expect(file).toContain("Зимняя сказка");
    expect(file).toContain(`transform="translate(40 0)"`);
    expect(file).not.toMatch(/script|onclick|alert|foreignObject|iframe|evil/i);
    // Превью — растровое, из того же рисунка.
    expect((await sharp((await readFile(deps.config, row.previewKey!))!.data).metadata()).format).toBe("webp");
    expect((await readFile(deps.config, source.originalKey))!.data.equals(SCENE)).toBe(true);
    expect(events.some((event) => event.type === "result" && event.data.id === result.id)).toBe(true);

    // Файл отдаётся так же безопасно, как любой SVG: в песочнице.
    const served = await app.request(svgUrl.pathname + svgUrl.search, { headers: me.headers });
    expect(served.status).toBe(200);
    expect(served.headers.get("content-security-policy")).toContain("sandbox");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");

    // Подробности — откуда она.
    const details = generationDetailsSchema.parse(await (await app.request(`/api/generations/${generation.id}`, { headers: me.headers })).json());
    expect(details.layers?.source?.id).toBe(source.id);
  });

  it("повтор с тем же clientId — та же работа", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, SCENE);
    const clientId = crypto.randomUUID();
    const first = await save(me, source.id, editedScene(), clientId);
    const second = await save(me, source.id, editedScene(), clientId);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(svgLayersResponseSchema.parse(await second.json()).result.id).toBe(svgLayersResponseSchema.parse(await first.json()).result.id);
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(1);
  });

  it("чужая или удалённая работа — 404, ничего не создаётся", async () => {
    const owner = await loginAs(testDb.current.db);
    const stranger = await loginAs(testDb.current.db);
    const source = await work(owner.user.id, SCENE);
    expect((await save(stranger, source.id, editedScene())).status).toBe(404);
    const deleted = await work(owner.user.id, SCENE, { deletedAt: new Date() });
    expect((await save(owner, deleted.id, editedScene())).status).toBe(404);
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });

  it("не SVG-работа, не SVG в теле, пустой рисунок — понятный отказ", async () => {
    const me = await loginAs(testDb.current.db);
    const png = await work(me.user.id, await sharp({ create: { width: 64, height: 64, channels: 3, background: "#fff" } }).png().toBuffer());
    expect((await save(me, png.id, editedScene())).status).toBe(422);
    const source = await work(me.user.id, SCENE);
    expect((await save(me, source.id, "<html><script>alert(1)</script></html>")).status).toBe(422);
    expect((await save(me, source.id, `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)).status).toBe(422);
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });

  it("больше предела — 413", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, SCENE);
    const huge = Buffer.alloc(SVG_LAYERS_MAX_BYTES + 1024, 0x20);
    expect((await save(me, source.id, huge)).status).toBe(413);
  });

  it("без входа — 401 (даже с телом больше предела: requireUser идёт до bodyLimit)", async () => {
    const response = await app.request(`/api/svg-layers?sourceResultId=${crypto.randomUUID()}&clientId=${crypto.randomUUID()}`, {
      method: "POST",
      headers: { "content-type": "image/svg+xml" },
      body: "<svg/>",
    });
    expect(response.status).toBe(401);

    const hugeAnon = await app.request(`/api/svg-layers?sourceResultId=${crypto.randomUUID()}&clientId=${crypto.randomUUID()}`, {
      method: "POST",
      headers: { "content-type": "image/svg+xml" },
      body: new Uint8Array(Buffer.alloc(SVG_LAYERS_MAX_BYTES + 1024, 0x20)),
    });
    expect(hugeAnon.status).toBe(401);
  });

  it("картинка data:, которой не было в исходном файле, — отказ; свои картинки переставлять можно", async () => {
    const me = await loginAs(testDb.current.db);
    const source = await work(me.user.id, SCENE);
    const foreign = editedScene().replace("</svg>", `<image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8DwHwMYGQgEAGPfAf8B0Ps3AAAAAElFTkSuQmCC" width="2" height="2"/></svg>`);
    const refused = await save(me, source.id, foreign);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: "invalid" });
    expect(await testDb.current.db.select().from(generations).where(eq(generations.sourceResultId, source.id))).toHaveLength(0);
  });

  it("сохранять слишком часто нельзя: сверх лимита — 429 с Retry-After", async () => {
    const me = await loginAs(testDb.current.db);
    const missing = crypto.randomUUID();
    const statuses: number[] = [];
    for (let i = 0; i < SVG_LAYERS_SAVE_LIMITS.perMinute.limit; i++) statuses.push((await save(me, missing, "<svg/>")).status);
    expect(statuses.every((status) => status === 404)).toBe(true);
    const limited = await save(me, missing, "<svg/>");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});
