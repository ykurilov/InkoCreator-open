import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

// PostgreSQL для тестов. Если TEST_DATABASE_URL не задан и база не отвечает, поднимаем службу db
// из docker-compose.yml отдельным проектом inkocreator-test: он общий для всех worktree, а каждый
// файл тестов (и каждый прогон браузерных тестов) создаёт в нём свою базу. Порт по умолчанию 55444 — не пересекается
// с другой тестовой базой на 55434.
const TEST_DB_PORT = process.env.TEST_DB_PORT ?? "55444";
export const testAdminUrl =
  process.env.TEST_DATABASE_URL ?? `postgres://inkocreator:inkocreator@127.0.0.1:${TEST_DB_PORT}/inkocreator`;

async function reachable(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

export async function ensureTestPostgres(): Promise<string> {
  if (await reachable(testAdminUrl)) return testAdminUrl;
  if (process.env.TEST_DATABASE_URL) throw new Error(`TEST_DATABASE_URL не отвечает: ${testAdminUrl}`);
  const composeFile = fileURLToPath(new URL("../../docker-compose.yml", import.meta.url));
  execFileSync("docker", ["compose", "-p", "inkocreator-test", "-f", composeFile, "up", "-d", "--wait", "db"], {
    stdio: "inherit",
    env: {
      // docker-compose.yml требует эти переменные у сервиса app; для запуска одной базы db они не используются.
      APP_ENCRYPTION_KEY: "test-compose-placeholder",
      FILES_URL_SECRET: "test-compose-placeholder",
      ...process.env,
      DB_PORT: TEST_DB_PORT,
    },
  });
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await reachable(testAdminUrl)) return testAdminUrl;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`PostgreSQL для тестов не поднялся: ${testAdminUrl}`);
}

/** Создать пустую базу рядом с админской и вернуть её адрес. */
export async function createDatabase(adminUrl: string, name: string): Promise<string> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function dropDatabase(adminUrl: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await client.end();
  }
}
