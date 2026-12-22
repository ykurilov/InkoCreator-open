import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

// База сервера браузерных тестов (scripts/e2e-server.ts пишет её адрес в файл по порту). Только для того, чего не
// сделать через страницы: например, сдвинуть 14 дней ожидания начисления.

export const e2eDatabaseUrlFile = (port: string | number | undefined) => join(tmpdir(), `inko-e2e-db-${port ?? "3210"}.url`);

export async function withE2eDatabase<T>(run: (client: pg.Client) => Promise<T>, port = process.env.E2E_PORT ?? "3210"): Promise<T> {
  const client = new pg.Client({ connectionString: readFileSync(e2eDatabaseUrlFile(port), "utf8").trim() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}
