import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { phosphorWeights } from "./scripts/phosphor-weights.ts";

const dir = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const aliases = {
  "@shared": dir("./shared"),
  "@server": dir("./server"),
  "@": dir("./src"),
};

// Порт сервера Hono в режиме разработки; Vite проксирует на него /api и /files.
const apiPort = process.env.PORT ?? "3000";

export default defineConfig({
  plugins: [react(), tailwindcss(), phosphorWeights()],
  resolve: { alias: aliases },
  // Только наше приложение: прототипы в prototypes/ не сканировать.
  optimizeDeps: { entries: ["index.html"] },
  server: {
    port: Number(process.env.VITE_PORT ?? 5173),
    proxy: {
      "/api": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
      "/files": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
      "/i/": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
      // Открытая страница публикации и её файлы — с сервера.
      "/w/": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
    },
  },
  build: {
    // Просмотр результата (/r/:id) и админка (/admin) — отдельные куски: маршруты подключают их через
    // lazy(() => import(...)), этого достаточно. Ручные группы кусков не нужны: группа забирает и все
    // зависимости (React, zod), и стартовая страница начинает грузить её сразу.
    outDir: "dist",
    rollupOptions: { input: { main: dir("./index.html") } },
  },
});
