// Создать админа или сбросить пароль админу: pnpm admin:create -- --email boss@example.com
// Пароль спрашивается без показа на экране; без терминала (скрипт, CI) — из переменной ADMIN_PASSWORD.
// Человек с такой почтой уже есть — он становится админом с новым паролем, все его сессии гаснут.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { emailSchema, newPasswordSchema } from "../shared/api/auth.ts";
import { upsertAdmin } from "../server/access/accounts.ts";
import { connectDatabase, runMigrations } from "../server/db/client.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

// pnpm передаёт разделитель «--» дальше как аргумент.
const { values } = parseArgs({ args: process.argv.slice(2).filter((arg) => arg !== "--"), options: { email: { type: "string" } } });
const email = emailSchema.safeParse(values.email ?? process.env.ADMIN_EMAIL ?? "");
if (!email.success) {
  console.error("Укажите почту: pnpm admin:create -- --email boss@example.com");
  process.exit(1);
}

async function askHidden(question: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  const answer = new Promise<string>((resolve) => rl.question(question, resolve));
  muted = true;
  const value = await answer;
  rl.close();
  process.stdout.write("\n");
  return value;
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) return process.env.ADMIN_PASSWORD ?? "";
  const first = await askHidden("Новый пароль: ");
  const second = await askHidden("Ещё раз: ");
  if (first !== second) {
    console.error("Пароли не совпали");
    process.exit(1);
  }
  return first;
}

const password = newPasswordSchema.safeParse(await readPassword());
if (!password.success) {
  console.error(password.error.issues[0]?.message ?? "Неверный пароль");
  process.exit(1);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL не задан");
  process.exit(1);
}
const database = connectDatabase(url, { max: 1 });
try {
  await runMigrations(database.db);
  const result = await upsertAdmin(database.db, email.data, password.data);
  console.log(result === "created" ? `Админ создан: ${email.data}` : `Пароль админа обновлён: ${email.data}`);
} finally {
  await database.close();
}
