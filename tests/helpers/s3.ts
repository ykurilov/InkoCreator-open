import { execFileSync } from "node:child_process";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { createS3Client, listS3Objects, type S3Settings } from "@server/files/s3";

// S3 для тестов. По умолчанию — S3-совместимый сервер adobe/s3mock в Docker (общий для всех worktree, как база
// тестов): каждый файл тестов пишет в свою папку бакета. Если заданы TEST_S3_ENDPOINT и остальные TEST_S3_* —
// те же тесты идут против настоящего бакета, в папке test-runs/<случайное>/, и после себя её убирают.

const MOCK_IMAGE = "adobe/s3mock:4.11.0";
const MOCK_CONTAINER = "inkocreator-test-s3";
const MOCK_PORT = process.env.TEST_S3_PORT ?? "59091";
const MOCK_BUCKET = "inkocreator-test";

async function reachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

function liveSettings(): Omit<S3Settings, "prefix"> | null {
  const env = process.env;
  if (!env.TEST_S3_ENDPOINT) return null;
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} не задан`);
    return value;
  };
  return {
    endpoint: env.TEST_S3_ENDPOINT,
    region: need("TEST_S3_REGION"),
    bucket: need("TEST_S3_BUCKET"),
    accessKeyId: need("TEST_S3_ACCESS_KEY_ID"),
    secretAccessKey: need("TEST_S3_SECRET_ACCESS_KEY"),
  };
}

async function ensureMock(): Promise<Omit<S3Settings, "prefix">> {
  const endpoint = `http://127.0.0.1:${MOCK_PORT}`;
  if (!(await reachable(endpoint))) {
    try {
      execFileSync(
        "docker",
        ["run", "-d", "--name", MOCK_CONTAINER, "-p", `127.0.0.1:${MOCK_PORT}:9090`, "-e", `COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=${MOCK_BUCKET}`, MOCK_IMAGE],
        { stdio: "pipe" },
      );
    } catch {
      // Контейнер уже есть: остановленный после прошлого прогона — запустить, поднимаемый соседним прогоном — ждать.
      execFileSync("docker", ["start", MOCK_CONTAINER], { stdio: "pipe" });
    }
    for (let attempt = 0; attempt < 60 && !(await reachable(endpoint)); attempt++) await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!(await reachable(endpoint))) throw new Error(`S3 для тестов не поднялся: ${endpoint}`);
  }
  return { endpoint, region: "us-east-1", bucket: MOCK_BUCKET, accessKeyId: "test", secretAccessKey: "test" };
}

export type TestS3 = { settings: S3Settings; live: boolean; cleanup(): Promise<void> };

/** Бакет для файла тестов: своя папка (prefix), `cleanup` убирает всё в ней. */
export async function createTestS3(): Promise<TestS3> {
  const live = liveSettings();
  const base = live ?? (await ensureMock());
  const prefix = `${live ? "test-runs/" : ""}${crypto.randomUUID()}/`;
  const settings = { ...base, prefix };
  return {
    settings,
    live: live !== null,
    async cleanup() {
      const client = createS3Client(settings);
      const keys = [...(await listS3Objects(client, settings.bucket, prefix)).keys()];
      // По одному: пакетное удаление требует контрольной суммы, которую понимают не все S3-совместимые хранилища.
      await Promise.all(keys.map((Key) => client.send(new DeleteObjectCommand({ Bucket: settings.bucket, Key }))));
      client.destroy();
    },
  };
}
