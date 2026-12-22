import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { developmentEncryptionKey } from "@server/key-sets/crypto";
import { launchBody } from "../helpers/generations";
import { loginAs } from "../helpers/session";
import { sseReader } from "../helpers/sse";
import { useTestDatabase } from "./setup/db";

// Выкладка без простоя на настоящих процессах: две копии сервера («синяя» и «зелёная») на одной базе, перед ними
// переключатель, как nginx. Пока пользователь запускает генерации, поднимаем новую копию, переключаем на неё
// трафик и останавливаем старую (SIGTERM). Ни один запуск не теряется, задача уходит провайдеру ровно один раз.

const testDb = useTestDatabase();
const START_BALANCE = 100_000;
const DRAIN_MS = 20_000;
const children: ChildProcess[] = [];
const closers: Array<() => Promise<unknown>> = [];
let scratch = "";

afterAll(async () => {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  for (const close of closers.splice(0)) await close().catch(() => {});
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Copy = { name: string; port: number; url: string; process: ChildProcess; exited: Promise<number | null>; log: string[] };

async function startCopy(name: string, shared: { filesDir: string; providerDir: string }): Promise<Copy> {
  const port = await freePort();
  const log: string[] = [];
  const child = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      TEST_LOGIN: "1",
      IMAGE_PROVIDER: "fake",
      FAKE_PROVIDER_DIR: shared.providerDir,
      FAKE_PROVIDER_DELAY_MS: "1500",
      AGENT_MODEL: "off",
      DATABASE_URL: testDb.current.url,
      // Совпадает с tests/helpers/key-sets.ts (loginAs): внешний APP_ENCRYPTION_KEY из окружения или .env не должен ломать расшифровку набора.
      APP_ENCRYPTION_KEY: developmentEncryptionKey().toString("hex"),
      FILES_DIR: shared.filesDir,
      FILES_URL_SECRET: "zd-files-secret-0123456789abcdef0123",
      PORT: String(port),
      HOST: "127.0.0.1",
      SHUTDOWN_DRAIN_MS: String(DRAIN_MS),
      // Срок генерации меньше срока остановки (config.ts); подделке поставщика нужно 1,5 с.
      GENERATION_TIMEOUT_MS: String(DRAIN_MS - 2_000),
      // Запуски идут пачкой: лимит работ одновременно здесь не проверяется.
      MAX_ACTIVE_WORKS: "1000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout!.on("data", (chunk) => log.push(`[${name}] ${chunk}`));
  child.stderr!.on("data", (chunk) => log.push(`[${name}] ${chunk}`));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`копия ${name} не стартовала:\n${log.join("")}`);
    const health = await fetch(`${url}/api/health`).catch(() => null);
    if (health?.status === 200) break;
    if (Date.now() > deadline) throw new Error(`копия ${name} не ответила на health:\n${log.join("")}`);
    await pause(200);
  }
  return { name, port, url, process: child, exited, log };
}

/** Переключатель перед копиями, как nginx: все запросы идут на текущую копию; переключение — атомарно. */
async function startSwitch(initial: Copy) {
  let target = initial;
  const server = http.createServer((request, response) => {
    const upstream = http.request(
      { host: "127.0.0.1", port: target.port, path: request.url, method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, switchTo: (copy: Copy) => void (target = copy) };
}

describe("выкладка без простоя: две копии на настоящих процессах", () => {
  it("новая копия поднялась, трафик переключён, старая остановлена — ни один запуск не потерян и не отправлен дважды", { timeout: 120_000 }, async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "ykc-zd-"));
    const shared = { filesDir: path.join(scratch, "files"), providerDir: path.join(scratch, "provider") };
    const session = await loginAs(testDb.current.db, { balance: START_BALANCE });
    const headers = { ...session.headers, "content-type": "application/json" };

    const blue = await startCopy("blue", shared);
    const nginx = await startSwitch(blue);

    // Вкладка пользователя открыта у старой копии.
    const tabResponse = await fetch(`${blue.url}/api/events`, { headers: session.headers });
    const tab = sseReader(tabResponse);
    expect((await tab.next()).comment).toBe("connected");

    // Пользователь запускает генерации каждые 150 мс, пока идёт выкладка.
    const outcomes: { status: number; price: number; retries: number }[] = [];
    let launching = true;
    const launcher = (async () => {
      while (launching) {
        const body = launchBody({ prompt: `кот ${outcomes.length}`, count: 1 });
        let retries = 0;
        let status = 0;
        // Как браузер: сбой связи или 502/503/504 — тот же запрос с тем же clientId.
        for (; retries < 50; retries++) {
          const response = await fetch(`${nginx.url}/api/generations`, { method: "POST", headers, body: JSON.stringify(body) }).catch(() => null);
          status = response?.status ?? 0;
          await response?.arrayBuffer();
          if (status !== 0 && status !== 502 && status !== 503 && status !== 504) break;
          await pause(300);
        }
        outcomes.push({ status, price: body.expectedPrice, retries });
        await pause(150);
      }
    })();

    await pause(1500);
    const lastBlueEvent = await tab.nextEvent(5_000);

    const green = await startCopy("green", shared);
    nginx.switchTo(green);
    blue.process.kill("SIGTERM");

    // Старая копия честно говорит «ухожу», но запросы, пришедшие к ней напрямую, ещё обслуживает.
    let health: Response | null = null;
    for (let i = 0; i < 50; i++) {
      health = await fetch(`${blue.url}/api/health`);
      if (health.status === 503) break;
      await pause(50);
    }
    expect(health!.status).toBe(503);
    expect(await health!.json()).toMatchObject({ status: "draining" });
    const late = launchBody({ prompt: "запуск к уходящей копии", count: 1 });
    const lateResponse = await fetch(`${blue.url}/api/generations`, { method: "POST", headers, body: JSON.stringify(late) });
    expect(lateResponse.status).toBe(201);
    const lateId = ((await lateResponse.json()) as { generation: { id: string } }).generation.id;

    await pause(1500);
    launching = false;
    await launcher;

    // Старая копия доделала своё и вышла сама, без принудительного завершения.
    const blueCode = await Promise.race([blue.exited, pause(DRAIN_MS + 5_000).then(() => "висит" as const)]);
    expect(blueCode, blue.log.join("")).toBe(0);

    // Вкладка переподключается к новой копии с последним id старой — новая просит перечитать всё.
    const again = sseReader(await fetch(`${nginx.url}/api/events`, { headers: { ...session.headers, "last-event-id": lastBlueEvent.id! } }));
    expect((await again.next()).comment).toBe("connected");
    expect((await again.nextEvent()).event).toBe("resync");
    await again.close();

    expect(outcomes.length).toBeGreaterThan(10);
    expect(outcomes.filter((o) => o.status !== 201)).toEqual([]);
    expect(outcomes.filter((o) => o.retries > 0)).toEqual([]);

    // Все генерации, включая принятую уходящей копией, доходят до конца.
    const pool = testDb.current.pool;
    const deadline = Date.now() + 30_000;
    let rows: { id: string; status: string; provider_task_id: string }[] = [];
    for (;;) {
      ({ rows } = await pool.query("select id, status, provider_task_id from generations where user_id = $1", [session.user.id]));
      if (rows.every((row) => row.status === "completed") || Date.now() > deadline) break;
      await pause(300);
    }
    expect(rows).toHaveLength(outcomes.length + 1);
    expect(rows.filter((row) => row.status !== "completed")).toEqual([]);
    expect(rows.map((row) => row.id)).toContain(lateId);

    const submits = (await readFile(path.join(shared.providerDir, "submits.log"), "utf8")).trim().split("\n");
    const counts = new Map<string, number>();
    for (const taskId of submits) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    for (const row of rows) expect(counts.get(row.provider_task_id), row.id).toBe(1);

    const spent = outcomes.reduce((sum, o) => sum + o.price, 0) + late.expectedPrice;
    const { rows: balance } = await pool.query("select balance from users where id = $1", [session.user.id]);
    expect(balance[0].balance).toBe(START_BALANCE - spent);

    green.process.kill("SIGTERM");
    expect(await green.exited, green.log.join("")).toBe(0);
    await tab.close().catch(() => {});
  });
});
