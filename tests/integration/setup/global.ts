import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import type { TestProject } from "vitest/node";
import { ensureTestPostgres } from "../../helpers/postgres";

export default async function setup(project: TestProject) {
  // Модель неба (88 МБ) в git нет: на чистой машине скачивается один раз в кэш вне проекта, дальше — копия оттуда.
  execFileSync(process.execPath, ["scripts/fetch-mask-models.mjs"], {
    stdio: "inherit",
    env: { ...process.env, MASK_MODELS_CACHE: process.env.MASK_MODELS_CACHE ?? `${homedir()}/.cache/inkocreator/mask-models` },
  });
  project.provide("testDatabaseAdminUrl", await ensureTestPostgres());
}

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseAdminUrl: string;
  }
}
