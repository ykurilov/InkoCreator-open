// pnpm dev: сервер Hono (перезапуск при правках) + Vite. Vite проксирует /api и /files на сервер.
import { spawn, type ChildProcess } from "node:child_process";

// Разработка: явный NODE_ENV — без него сервер требует APP_ENCRYPTION_KEY (ключ разработки только по явному выбору).
process.env.NODE_ENV ??= "development";

const children: ChildProcess[] = [
  spawn("pnpm", ["exec", "tsx", "watch", "--clear-screen=false", "server/index.ts"], { stdio: "inherit" }),
  spawn("pnpm", ["exec", "vite"], { stdio: "inherit" }),
];

function stop(code: number) {
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  process.exit(code);
}
for (const child of children) child.on("exit", (code) => stop(code ?? 0));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
