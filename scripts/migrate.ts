// Применяет миграции server/db/migrations к базе из DATABASE_URL.
import { connectDatabase, runMigrations } from "../server/db/client.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL не задан");
  process.exit(1);
}
const database = connectDatabase(url, { max: 1 });
try {
  await runMigrations(database.db);
  console.log("Миграции применены");
} finally {
  await database.close();
}
