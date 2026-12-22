import { defineConfig } from "vitest/config";
import { aliases } from "./vite.config.ts";

export default defineConfig({
  resolve: { alias: aliases },
  test: {
    // На iMac одна задача — не больше 4 потоков.
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node" },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          globalSetup: ["tests/integration/setup/global.ts"],
          testTimeout: 20000,
          hookTimeout: 60000,
        },
      },
    ],
  },
});
