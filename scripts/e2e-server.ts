// Сервер для браузерных тестов: свежая база в тестовом PostgreSQL, TEST_LOGIN=1, IMAGE_PROVIDER=fake,
// раздаёт собранный dist/. Запускает его playwright.config.ts (webServer) после `pnpm build`.
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createDatabase, dropDatabase, ensureTestPostgres } from "../tests/helpers/postgres.ts";
import { e2eDatabaseUrlFile } from "../tests/helpers/e2e-database.ts";

const adminUrl = await ensureTestPostgres();
const name = `inko_e2e_${Date.now().toString(36)}_${process.pid}`;
const databaseUrl = await createDatabase(adminUrl, name);
// Адрес базы — тестам, которым нужно то, чего не сделать через страницы (сдвинуть срок начисления): tests/helpers/e2e-database.ts.
const databaseUrlFile = e2eDatabaseUrlFile(process.env.PORT);
writeFileSync(databaseUrlFile, databaseUrl);

// Основной сервер поднимает лимит работ одновременно: тесты наполняют ленту пачкой запусков подряд. Второй
// (E2E_DEFAULT_LIMITS=1) — с лимитом по умолчанию (tests/e2e/active-limit.spec.ts).
const limitsEnv = process.env.E2E_DEFAULT_LIMITS === "1" ? {} : { MAX_ACTIVE_WORKS: "100" };

const server = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
  stdio: "inherit",
  env: {
    ...process.env,
    NODE_ENV: "test",
    SERVE_CLIENT: "1",
    TEST_LOGIN: "1",
    IMAGE_PROVIDER: "fake",
    DATABASE_URL: databaseUrl,
    FILES_DIR: `tmp/e2e-files/${name}`,
    FILES_URL_SECRET: "e2e-files-secret-0123456789abcdef",
    // Внешний https-адрес сервера (если нужен клиенту или публичным ссылкам).
    PUBLIC_BASE_URL: "https://e2e.example.com",
    // Подделка готова через 0,7 с — карточку «в работе» тесты ещё успевают увидеть; кому нужно дольше — метка [fake:slow], —
    // и опрашивается часто: обычный ритм (2 с, при нескольких идущих задачах — до 5 с) заставлял каждый тест с генерацией
    // ждать лишние секунды.
    FAKE_PROVIDER_DELAY_MS: "700",
    FAKE_PROVIDER_POLL_MS: "250",
    ...limitsEnv,
  },
});

let cleaning = false;
async function cleanup(code: number) {
  if (cleaning) return;
  cleaning = true;
  server.kill("SIGTERM");
  await new Promise((resolve) => server.once("exit", resolve));
  await dropDatabase(adminUrl, name).catch(() => {});
  rmSync(databaseUrlFile, { force: true });
  process.exit(code);
}
server.on("exit", (code) => void cleanup(code ?? 0));
process.on("SIGTERM", () => void cleanup(0));
process.on("SIGINT", () => void cleanup(0));
