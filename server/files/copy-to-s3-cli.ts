import { createS3Client } from "./s3.ts";
import { copyFilesToS3 } from "./copy-to-s3.ts";

// Перенос файлов FILES_DIR в бакет S3 — запуск из контейнера приложения (docs/s3-files.md):
//   node --import tsx server/files/copy-to-s3-cli.ts --check   только сверка, ничего не пишет
//   node --import tsx server/files/copy-to-s3-cli.ts --copy    перенести недостающее и сверить
// Настройки — FILES_DIR и S3_* из окружения. Код выхода: 0 — всё с диска есть в бакете того же размера,
// 2 — есть расхождения (в режиме сверки до переноса это нормально), 1 — сбой.

const mode = process.argv[2];
if (mode !== "--check" && mode !== "--copy") {
  console.error("Укажите --check (только сверка) или --copy (перенос и сверка)");
  process.exit(1);
}

const env = process.env;
const names = ["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;
const absent = names.filter((name) => !env[name]);
if (absent.length > 0) {
  console.error(`Не заданы: ${absent.join(", ")}`);
  process.exit(1);
}
const dir = env.FILES_DIR ?? "data/files";
const settings = {
  endpoint: env.S3_ENDPOINT!,
  region: env.S3_REGION!,
  bucket: env.S3_BUCKET!,
  accessKeyId: env.S3_ACCESS_KEY_ID!,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
};
const client = createS3Client(settings);

try {
  const started = Date.now();
  const report = await copyFilesToS3({
    dir,
    client,
    bucket: settings.bucket,
    write: mode === "--copy",
    concurrency: Number(env.COPY_CONCURRENCY ?? 16),
    log: (line) => console.log(line),
  });
  const show = (keys: string[]) => keys.slice(0, 20).join(", ") + (keys.length > 20 ? ` … и ещё ${keys.length - 20}` : "");
  console.log(`итог: на диске ${report.local.files} файлов; не хватает в бакете: ${report.missing.length}; другого размера: ${report.sizeMismatch.length}; только в бакете: ${report.onlyInBucket}`);
  if (report.missing.length > 0) console.log(`не хватает: ${show(report.missing)}`);
  if (report.sizeMismatch.length > 0) console.log(`другого размера: ${show(report.sizeMismatch)}`);
  for (const failure of report.failed.slice(0, 20)) console.log(`ошибка: ${failure.key}: ${failure.error}`);
  console.log(`время: ${Math.round((Date.now() - started) / 1000)} с`);
  const synced = report.missing.length === 0 && report.sizeMismatch.length === 0 && report.failed.length === 0;
  console.log(synced ? "СВЕРКА: всё на месте" : "СВЕРКА: есть расхождения");
  process.exitCode = synced ? 0 : 2;
} catch (error) {
  console.error(`сбой: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  client.destroy();
}
