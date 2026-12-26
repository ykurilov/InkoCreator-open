import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "@server/config";

const full = {
  NODE_ENV: "production",
  PORT: "3100",
  DATABASE_URL: "postgres://u:p@127.0.0.1:5432/inkocreator",
  APP_ENCRYPTION_KEY: "a".repeat(64),
  FILES_DIR: "/data/files",
  FILES_URL_SECRET: "y".repeat(40),
  ADMIN_EMAIL: "Admin@Example.com",
  ADMIN_PASSWORD: "admin-password-1",
  GENERATION_TIMEOUT_MS: "480000",
  PUBLIC_BASE_URL: "https://studio.example.com",
};

const minimalTest = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://u:p@127.0.0.1:5432/t",
  TEST_LOGIN: "1",
  IMAGE_PROVIDER: "fake",
  FILES_URL_SECRET: "y".repeat(40),
};

describe("loadConfig", () => {
  it("читает все переменные из quickstart.md", () => {
    const config = loadConfig(full);
    expect(config).toMatchObject({
      nodeEnv: "production",
      port: 3100,
      databaseUrl: full.DATABASE_URL,
      testLogin: false,
      imageProvider: "elevenlabs",
      files: { dir: "/data/files", urlSecret: full.FILES_URL_SECRET },
      firstAdmin: { email: "admin@example.com", password: "admin-password-1" },
      generationTimeoutMs: 480000,
      publicBaseUrl: "https://studio.example.com",
    });
  });

  it("подставляет значения по умолчанию", () => {
    const { PUBLIC_BASE_URL, GENERATION_TIMEOUT_MS, ...rest } = full;
    const config = loadConfig(rest);
    expect(config.imageProvider).toBe("elevenlabs");
    expect(config.generationTimeoutMs).toBe(480000);
    expect(config.publicBaseUrl).toBeUndefined();
  });

  it("в тестовом режиме не требует ключа шифрования и первого админа", () => {
    const config = loadConfig(minimalTest);
    expect(config.testLogin).toBe(true);
    expect(config.imageProvider).toBe("fake");
    expect(config.encryptionKey).toHaveLength(32);
    expect(config.firstAdmin).toBeUndefined();
  });

  it("ключ разработки — только при явном NODE_ENV development или test; без NODE_ENV нужен APP_ENCRYPTION_KEY", () => {
    const { NODE_ENV: _unset, TEST_LOGIN: _login, ...withoutNodeEnv } = minimalTest;
    expect(() => loadConfig(withoutNodeEnv)).toThrow(/APP_ENCRYPTION_KEY/);
    expect(loadConfig({ ...withoutNodeEnv, APP_ENCRYPTION_KEY: "c".repeat(64) }).encryptionKey).toHaveLength(32);
    expect(loadConfig({ ...withoutNodeEnv, NODE_ENV: "development" }).encryptionKey).toHaveLength(32);
  });

  it("пустые значения из .env считаются незаданными", () => {
    const config = loadConfig({ ...full, TEST_LOGIN: "", IMAGE_PROVIDER: " ", PUBLIC_BASE_URL: "" });
    expect(config.testLogin).toBe(false);
    expect(config.imageProvider).toBe("elevenlabs");
    expect(config.publicBaseUrl).toBeUndefined();
  });

  it("ключи поставщиков — не в настройках (они в наборах в базе); ключ шифрования в продакшене обязателен", () => {
    expect(() => loadConfig(full)).not.toThrow();
    const { APP_ENCRYPTION_KEY, ...noKey } = full;
    expect(() => loadConfig(noKey)).toThrow(/APP_ENCRYPTION_KEY/);
    expect(() => loadConfig({ ...full, APP_ENCRYPTION_KEY: "short" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...full, DATABASE_URL: "" })).toThrow(/DATABASE_URL/);
  });

  it("запрещает TEST_LOGIN=1 в продакшене", () => {
    expect(() => loadConfig({ ...full, TEST_LOGIN: "1" })).toThrow(/TEST_LOGIN/);
  });

  it("TEST_LOGIN=1 — только при явном NODE_ENV=test: забытый NODE_ENV не открывает вход без пароля", () => {
    const { NODE_ENV: _unset, ...withoutNodeEnv } = minimalTest;
    expect(() => loadConfig(withoutNodeEnv)).toThrow(/TEST_LOGIN=1/);
    expect(() => loadConfig({ ...minimalTest, NODE_ENV: "development" })).toThrow(/TEST_LOGIN=1/);
    expect(loadConfig(minimalTest).testLogin).toBe(true);
  });

  it("первый админ: почта и пароль задаются вместе, пароль не короче 8 символов", () => {
    const { ADMIN_PASSWORD: _password, ...onlyEmail } = full;
    expect(() => loadConfig(onlyEmail)).toThrow(/ADMIN_EMAIL и ADMIN_PASSWORD/);
    expect(() => loadConfig({ ...full, ADMIN_PASSWORD: "short" })).toThrow(/ADMIN_PASSWORD/);
    expect(() => loadConfig({ ...full, ADMIN_EMAIL: "не почта" })).toThrow(/ADMIN_EMAIL/);
    const { ADMIN_EMAIL: _email, ADMIN_PASSWORD: _pass, ...none } = full;
    expect(loadConfig(none).firstAdmin).toBeUndefined();
  });

  it("запрещает IMAGE_PROVIDER=fake в продакшене", () => {
    expect(() => loadConfig({ ...full, IMAGE_PROVIDER: "fake" })).toThrow(/IMAGE_PROVIDER/);
  });

  it("Audit12 Task12e: запрещает устаревшее значение IMAGE_PROVIDER=runware", () => {
    expect(() => loadConfig({ ...full, IMAGE_PROVIDER: "runware" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...minimalTest, IMAGE_PROVIDER: "runware" })).toThrow(/IMAGE_PROVIDER/);
  });

  it("раздаёт собранный клиент в продакшене или по SERVE_CLIENT=1", () => {
    expect(loadConfig(full).serveClient).toBe(true);
    expect(loadConfig(minimalTest).serveClient).toBe(false);
    expect(loadConfig({ ...minimalTest, SERVE_CLIENT: "1" }).serveClient).toBe(true);
  });

  it("отклоняет неверные числа", () => {
    expect(() => loadConfig({ ...full, GENERATION_TIMEOUT_MS: "abc" })).toThrow(/GENERATION_TIMEOUT_MS/);
  });

  it("видео: настройки по умолчанию", () => {
    const config = loadConfig(full);
    expect(config.videoGenerationTimeoutMs).toBe(2_700_000);
    expect(config.videoLateWatchMs).toBe(86_400_000);
    expect(config.videoMaxBytes).toBe(524_288_000);
    expect(config.videoProcessingConcurrency).toBe(2);
  });

  it("видео: читает свои значения", () => {
    const config = loadConfig({
      ...full,
      VIDEO_GENERATION_TIMEOUT_MS: "3600000",
      VIDEO_LATE_WATCH_MS: "7200000",
      VIDEO_MAX_BYTES: "1000000",
      VIDEO_PROCESSING_CONCURRENCY: "1",
    });
    expect(config).toMatchObject({
      videoGenerationTimeoutMs: 3_600_000,
      videoLateWatchMs: 7_200_000,
      videoMaxBytes: 1_000_000,
      videoProcessingConcurrency: 1,
    });
  });

  it("срок видео не меньше 45 минут (FR-013), остальные числа — положительные целые", () => {
    expect(() => loadConfig({ ...full, VIDEO_GENERATION_TIMEOUT_MS: "2699999" })).toThrow(/VIDEO_GENERATION_TIMEOUT_MS/);
    expect(loadConfig({ ...full, VIDEO_GENERATION_TIMEOUT_MS: "2700000" }).videoGenerationTimeoutMs).toBe(2_700_000);
    expect(() => loadConfig({ ...full, VIDEO_MAX_BYTES: "0" })).toThrow(/VIDEO_MAX_BYTES/);
    expect(() => loadConfig({ ...full, VIDEO_PROCESSING_CONCURRENCY: "0" })).toThrow(/VIDEO_PROCESSING_CONCURRENCY/);
    expect(() => loadConfig({ ...full, VIDEO_LATE_WATCH_MS: "abc" })).toThrow(/VIDEO_LATE_WATCH_MS/);
  });

  it("срок картинок на срок видео не влияет", () => {
    const config = loadConfig({ ...full, GENERATION_TIMEOUT_MS: "60000" });
    expect(config.generationTimeoutMs).toBe(60_000);
    expect(config.videoGenerationTimeoutMs).toBe(2_700_000);
  });

  it("выход наружу: прокси из HTTPS_PROXY, без него — напрямую", () => {
    expect(loadConfig(full).outboundProxyUrl).toBeUndefined();
    expect(loadConfig({ ...full, HTTPS_PROXY: "http://egress:3128" }).outboundProxyUrl).toBe("http://egress:3128");
    expect(() => loadConfig({ ...full, HTTPS_PROXY: "не адрес" })).toThrow(/HTTPS_PROXY/);
  });

});

describe("loadConfig: окончательное удаление работ", () => {
  it("удалённые работы хранятся 30 дней по умолчанию, срок задаётся DELETED_RESULTS_RETENTION_DAYS", () => {
    expect(loadConfig(minimalTest).deletedResultsRetentionDays).toBe(30);
    expect(loadConfig({ ...minimalTest, DELETED_RESULTS_RETENTION_DAYS: "7" }).deletedResultsRetentionDays).toBe(7);
    expect(() => loadConfig({ ...minimalTest, DELETED_RESULTS_RETENTION_DAYS: "6" })).toThrow(/DELETED_RESULTS_RETENTION_DAYS: не меньше 7 дней/);
    expect(() => loadConfig({ ...minimalTest, DELETED_RESULTS_RETENTION_DAYS: "0" })).toThrow(ConfigError);
  });

  it("одновременно в работе у пользователя — 8 по умолчанию, число задаётся MAX_ACTIVE_WORKS", () => {
    expect(loadConfig(minimalTest).maxActiveWorks).toBe(8);
    expect(loadConfig({ ...minimalTest, MAX_ACTIVE_WORKS: "12" }).maxActiveWorks).toBe(12);
    expect(() => loadConfig({ ...minimalTest, MAX_ACTIVE_WORKS: "0" })).toThrow(ConfigError);
  });

  it("срок хранения видеофайлов — 14 дней по умолчанию, 0 отключает, отрицательные отклоняются", () => {
    expect(loadConfig(minimalTest).videoRetentionDays).toBe(14);
    expect(loadConfig({ ...minimalTest, VIDEO_RETENTION_DAYS: "30" }).videoRetentionDays).toBe(30);
    expect(loadConfig({ ...minimalTest, VIDEO_RETENTION_DAYS: "0" }).videoRetentionDays).toBe(0);
    expect(() => loadConfig({ ...minimalTest, VIDEO_RETENTION_DAYS: "-1" })).toThrow(/VIDEO_RETENTION_DAYS/);
    expect(() => loadConfig({ ...minimalTest, VIDEO_RETENTION_DAYS: "1.5" })).toThrow(/VIDEO_RETENTION_DAYS/);
    expect(() => loadConfig({ ...minimalTest, VIDEO_RETENTION_DAYS: "abc" })).toThrow(/VIDEO_RETENTION_DAYS/);
  });
});

describe("журнал ошибок в настройках", () => {
  it("цвет копии из APP_COLOR — имя её файлов журнала; другой цвет не принимается", () => {
    expect(loadConfig({ ...minimalTest, ERROR_LOG_DIR: "/data/logs", APP_COLOR: "green" })).toMatchObject({
      errorLog: { dir: "/data/logs", instance: "green" },
    });
    expect(loadConfig(minimalTest).errorLog).toBeUndefined();
    expect(() => loadConfig({ ...minimalTest, APP_COLOR: "red" })).toThrow(ConfigError);
  });

  it("частота опроса подделки из FAKE_PROVIDER_POLL_MS — только при IMAGE_PROVIDER=fake; нет — обычный ритм", () => {
    expect(loadConfig({ ...minimalTest, FAKE_PROVIDER_POLL_MS: "200" }).fakeProvider?.pollMs).toBe(200);
    expect(loadConfig(minimalTest).fakeProvider?.pollMs).toBeUndefined();
    expect(loadConfig({ ...full, FAKE_PROVIDER_POLL_MS: "200" }).fakeProvider).toBeUndefined();
    expect(() => loadConfig({ ...minimalTest, FAKE_PROVIDER_POLL_MS: "0" })).toThrow(ConfigError);
  });
});

describe("срок генерации и срок остановки копии", () => {
  it("генерация не дольше срока, за который уходящая копия доделывает начатое: иначе запрос к Meta не дождаться", () => {
    expect(() => loadConfig({ ...full, GENERATION_TIMEOUT_MS: "600000", SHUTDOWN_DRAIN_MS: "600000" })).toThrow(/GENERATION_TIMEOUT_MS/);
    expect(() => loadConfig({ ...full, GENERATION_TIMEOUT_MS: "480000", SHUTDOWN_DRAIN_MS: "600000" })).not.toThrow();
  });
});

describe("настройки Antidebot MCP", () => {
  it("без ANTIDEBOT_* секция antidebot отсутствует", () => {
    expect(loadConfig(minimalTest).antidebot).toBeUndefined();
  });

  it("читает все переменные Antidebot и подставляет ELEVENLABS_MCP_URL по умолчанию", () => {
    const config = loadConfig({
      ...minimalTest,
      ANTIDEBOT_BASE_URL: "http://127.0.0.1:4555/",
      ANTIDEBOT_API_TOKEN: "master-secret-token",
      ANTIDEBOT_VNC_URL: "http://127.0.0.1:3541/",
      ANTIDEBOT_VNC_BASIC_AUTH: "vncuser:vncpass",
    });
    expect(config.antidebot).toEqual({
      baseUrl: "http://127.0.0.1:4555",
      apiToken: "master-secret-token",
      vncUrl: "http://127.0.0.1:3541",
      vncBasicAuth: "vncuser:vncpass",
      mcpUrl: "https://api.elevenlabs.io/v1/mcp",
      oauthClientId: "https://vscode.dev/oauth/client-metadata.json",
    });
  });

  it("принимает свой ELEVENLABS_MCP_CLIENT_ID (https) и отклоняет не-https значения", () => {
    const custom = loadConfig({
      ...minimalTest,
      ANTIDEBOT_BASE_URL: "http://127.0.0.1:4555",
      ANTIDEBOT_API_TOKEN: "master-secret-token",
      ELEVENLABS_MCP_CLIENT_ID: "https://cursor.com/oauth/client-metadata.json",
    });
    expect(custom.antidebot?.oauthClientId).toBe("https://cursor.com/oauth/client-metadata.json");

    expect(() =>
      loadConfig({
        ...minimalTest,
        ANTIDEBOT_BASE_URL: "http://127.0.0.1:4555",
        ANTIDEBOT_API_TOKEN: "master-secret-token",
        ELEVENLABS_MCP_CLIENT_ID: "http://vscode.dev/oauth/client-metadata.json",
      }),
    ).toThrow(/ELEVENLABS_MCP_CLIENT_ID/);

    expect(() =>
      loadConfig({
        ...minimalTest,
        ELEVENLABS_MCP_CLIENT_ID: "not-a-url",
      }),
    ).toThrow(/ELEVENLABS_MCP_CLIENT_ID/);
  });

  it("принимает свой ELEVENLABS_MCP_URL и отклоняет неполную пару BASE_URL / API_TOKEN", () => {
    const config = loadConfig({
      ...minimalTest,
      ANTIDEBOT_BASE_URL: "http://127.0.0.1:4555",
      ANTIDEBOT_API_TOKEN: "master-secret-token",
      ELEVENLABS_MCP_URL: "https://mcp.example.com/v1/mcp",
    });
    expect(config.antidebot?.mcpUrl).toBe("https://mcp.example.com/v1/mcp");
    expect(config.antidebot?.vncUrl).toBeUndefined();

    expect(() => loadConfig({ ...minimalTest, ANTIDEBOT_BASE_URL: "http://127.0.0.1:4555" })).toThrow(/ANTIDEBOT_BASE_URL.*ANTIDEBOT_API_TOKEN/);
    expect(() => loadConfig({ ...minimalTest, ANTIDEBOT_API_TOKEN: "only-token" })).toThrow(/ANTIDEBOT_BASE_URL.*ANTIDEBOT_API_TOKEN/);
    expect(() => loadConfig({ ...minimalTest, ANTIDEBOT_BASE_URL: "not-a-url", ANTIDEBOT_API_TOKEN: "tok" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...minimalTest, ANTIDEBOT_VNC_URL: "not-a-url" })).toThrow(ConfigError);
  });
});
