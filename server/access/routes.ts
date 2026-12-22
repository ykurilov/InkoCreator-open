// /api/auth/*: вход, выход, «кто я», смена своего пароля (+ тестовые маршруты при TEST_LOGIN=1).
import { eq } from "drizzle-orm";
import { changePasswordBodySchema, loginBodySchema, type MeResponse } from "@shared/api/auth";
import { withTransaction } from "../db/client.ts";
import { users } from "../db/schema.ts";
import type { AppDeps, ModuleRoutes } from "../deps.ts";
import { clientAddressOf } from "../http/client-address.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { readJson } from "../http/read-json.ts";
import { accessEnded, accessState, setPassword } from "./accounts.ts";
import { invalidateViewer, invalidateViewerUser } from "./file-viewer.ts";
import { loginSucceeded, startLoginAttempt } from "./login-attempts.ts";
import { requireUser, toSessionUser } from "./middleware.ts";
import { verifyAgainstNothing, verifyPassword } from "./passwords.ts";
import { clearSessionCookie, createSession, deleteSessionByToken, findSession, sessionToken, writeSessionCookie } from "./sessions.ts";
import { testRoutes } from "./test-auth.ts";

const invalidCredentials = (status: 400 | 401) => new HttpError(status, "invalid_credentials", "Неверная почта или пароль");
const tooManyAttempts = (retryAfterSeconds: number) =>
  new HttpError(429, "too_many_attempts", `Слишком много попыток входа. Попробуйте через ${Math.ceil(retryAfterSeconds / 60)} мин.`, { retryAfterSeconds });

async function signIn(deps: AppDeps, email: string, password: string, address: string) {
  const now = deps.clock.now();
  const started = await startLoginAttempt(deps.db, { email, address }, now);
  if ("retryAfterSeconds" in started) return { error: tooManyAttempts(started.retryAfterSeconds) };
  const [user] = await deps.db.select().from(users).where(eq(users.email, email));
  const matches = user?.passwordHash ? await verifyPassword(password, user.passwordHash) : await verifyAgainstNothing(password);
  if (!user || !matches) return { error: invalidCredentials(401) };
  return withTransaction(deps.db, async (tx) => {
    const [fresh] = await tx.select().from(users).where(eq(users.id, user.id)).for("update");
    if (!fresh || fresh.passwordHash !== user.passwordHash) return { error: invalidCredentials(401) };
    await loginSucceeded(tx, started.attempt);
    const state = accessState(fresh, now);
    if (state !== "open") return { error: accessEnded(state) };
    return { user: fresh, token: await createSession(tx, fresh.id, now) };
  });
}

export const routes: ModuleRoutes = (app, deps) => {
  app.post("/api/auth/login", async (c) => {
    const body = loginBodySchema.safeParse(await readJson(c));
    if (!body.success) throw invalid(body.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    const result = await signIn(deps, body.data.email, body.data.password, clientAddressOf(c, deps.config));
    if ("error" in result) {
      const error = result.error!;
      if (error.code === "too_many_attempts") c.header("Retry-After", String(error.extra.retryAfterSeconds));
      throw error;
    }
    writeSessionCookie(c, deps, result.token);
    return c.json({ user: toSessionUser(result.user) } satisfies MeResponse);
  });

  app.post("/api/auth/logout", async (c) => {
    const token = sessionToken(c);
    const ended = token ? await deleteSessionByToken(deps.db, token) : null;
    invalidateViewer(deps, token);
    clearSessionCookie(c, deps);
    c.header("Clear-Site-Data", '"cache"');
    if (ended) deps.bus.publish(ended.userId, { type: "signed-out", data: { onlySession: ended.sessionId } });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", requireUser(deps), (c) => c.json({ user: c.var.user } satisfies MeResponse));

  app.post("/api/auth/password", requireUser(deps), async (c) => {
    const body = changePasswordBodySchema.parse(await readJson(c));
    const session = await findSession(deps.db, sessionToken(c)!, deps.clock.now());
    if (!session) throw new HttpError(401, "unauthenticated", "Нужно войти");
    const started = await startLoginAttempt(deps.db, { email: session.user.email, address: clientAddressOf(c, deps.config) }, deps.clock.now());
    if ("retryAfterSeconds" in started) throw tooManyAttempts(started.retryAfterSeconds);
    if (!(await verifyPassword(body.currentPassword, session.user.passwordHash))) throw invalidCredentials(400);
    await loginSucceeded(deps.db, started.attempt);
    const updated = await setPassword(deps.db, session.user.id, body.newPassword, session.id, {
      passwordHash: session.user.passwordHash,
      sessionId: session.id,
    });
    if (!updated) throw new HttpError(401, "unauthenticated", "Нужно войти");
    invalidateViewerUser(deps, session.user.id, { exceptSession: session.id });
    deps.bus.publish(session.user.id, { type: "signed-out", data: { exceptSession: session.id } });
    return c.json({ user: c.var.user } satisfies MeResponse);
  });

  if (deps.config.testLogin) testRoutes(app, deps);
};
