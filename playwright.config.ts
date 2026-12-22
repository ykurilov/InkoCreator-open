import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 3210);
const baseURL = `http://127.0.0.1:${port}`;

// Браузерные тесты проверяют, что части работают вместе. Телефон — только то, что зависит от экрана;
// WebKit — только тесты с меткой @webkit. Сервер: TEST_LOGIN=1, IMAGE_PROVIDER=fake, своя свежая база.
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  workers: 4,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] }, grepInvert: /@phone-only|@webkit-only/ },
    {
      name: "phone",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      grep: /@phone/,
    },
    { name: "webkit", use: { ...devices["Desktop Safari"] }, grep: /@webkit/ },
  ],
  webServer: [
    {
      command: "pnpm build && tsx scripts/e2e-server.ts",
      url: `${baseURL}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { PORT: String(port), HOST: "127.0.0.1" },
      stdout: "pipe",
      // Без этого Playwright гасит сервер SIGKILL, и его тестовая база остаётся в общем Postgres навсегда.
      gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    },
    // Второй сервер с лимитами по умолчанию (tests/e2e/active-limit.spec.ts). Клиент раздаёт тот же dist/, собранный первым.
    {
      command: "tsx scripts/e2e-server.ts",
      url: `http://127.0.0.1:${port + 1}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { PORT: String(port + 1), HOST: "127.0.0.1", E2E_DEFAULT_LIMITS: "1" },
      stdout: "pipe",
      gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    },
  ],
});
