import { loadConfig } from "../config.ts";
import { connectDatabase } from "../db/client.ts";
import { backfillMiddleImages } from "./middle-backfill.ts";

// Догонка среднего размера у старых работ (middle-backfill.ts). Запуск из работающего контейнера приложения:
//   docker compose -p inkocreator exec -T app-<цвет> node --import tsx server/files/middle-backfill-cli.ts
// Настройки — из окружения контейнера. MIDDLE_CONCURRENCY — сколько картинок сразу (по умолчанию 2).
// Можно прервать (Ctrl+C) и запустить снова: готовые пропускаются. Код выхода: 0 — без сбоев, 2 — были сбои, 1 — авария.

const config = loadConfig();
const database = connectDatabase(config.databaseUrl, { max: 2 });
let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
  console.log("останавливаюсь после текущей порции…");
});

try {
  const report = await backfillMiddleImages(
    { db: database.db, config },
    { concurrency: Number(process.env.MIDDLE_CONCURRENCY ?? 2), log: (line) => console.log(line), shouldStop: () => stopping },
  );
  console.log(`итог: сделано ${report.made}, сбоев ${report.failed}${stopping ? " (остановлено, остаток — следующим запуском)" : ""}`);
  process.exitCode = report.failed > 0 ? 2 : 0;
} catch (error) {
  console.error(`авария: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await database.close();
}
