// Тестовый вход без пароля (только при TEST_LOGIN=1 в NODE_ENV=test).
import { eq } from "drizzle-orm";
import { z } from "zod";
import { newId } from "../db/ids.ts";
import { keySets, references, users } from "../db/schema.ts";
import type { App, AppDeps } from "../deps.ts";
import { insertKeySet } from "../key-sets/repo.ts";
import { clearSessionCookie, createSession, deleteSessionByToken, sessionToken, writeSessionCookie } from "./sessions.ts";

const TEST_KEY_SET_NAME = "Тестовый набор (подделка)";
const loginBody = z.object({
  email: z.string().email(),
  role: z.enum(["user", "admin"]).default("user"),
  name: z.string().nullable().default(null),
  access: z.enum(["active", "blocked"]).default("active"),
  balance: z.number().int().min(0).default(0),
  uploadedBytes: z.number().int().min(0).default(0),
  mcpEnabled: z.boolean().default(false),
});

async function testKeySet(deps: AppDeps): Promise<string | null> {
  if (deps.config.imageProvider !== "fake") return null;
  const [existing] = await deps.db.select({ id: keySets.id }).from(keySets).where(eq(keySets.name, TEST_KEY_SET_NAME)).limit(1);
  if (existing) return existing.id;
  return (await insertKeySet(deps.db, { name: TEST_KEY_SET_NAME, elevenlabsMcpMaxUsers: null })).id;
}

export function testRoutes(app: App, deps: AppDeps) {
  app.post("/api/test/login", async (c) => {
    const body = loginBody.parse(await c.req.json());
    const email = body.email.toLowerCase();
    await deps.db.insert(users)
      .values({ id: newId(), email, role: body.role, name: body.name, access: body.access, balance: body.balance, keySetId: await testKeySet(deps), mcpEnabled: body.mcpEnabled })
      .onConflictDoNothing({ target: users.email });
    const [user] = await deps.db.select({ id: users.id }).from(users).where(eq(users.email, email));
    const now = deps.clock.now();
    if (body.uploadedBytes > 0) {
      const id = newId();
      await deps.db.insert(references).values({ id, userId: user!.id, source: "upload", fileKey: `u/${user!.id}/reference/${id}.webp`, bytes: body.uploadedBytes, mime: "image/webp", createdAt: now });
    }
    writeSessionCookie(c, deps, await createSession(deps.db, user!.id, now));
    return c.json({ ok: true });
  });

  app.post("/api/test/logout", async (c) => {
    const token = sessionToken(c);
    if (token) await deleteSessionByToken(deps.db, token);
    clearSessionCookie(c, deps);
    return c.json({ ok: true });
  });
}
