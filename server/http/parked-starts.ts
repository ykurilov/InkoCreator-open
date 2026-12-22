import { randomBytes } from "node:crypto";
import type { BootstrapBody } from "./bootstrap.ts";

// Старт страницы студии, не успевший к её сроку, доделывается здесь, а клиент забирает его через
// /api/bootstrap?start=<ключ>: на один заход страницы — один старт, а ответ приходит, как только база его отдала.
// Ключ случайный и одноразовый; ответ отдаётся только тому же человеку. Не забрали — забывается через полминуты.

const KEEP_AFTER_DONE_MS = 30_000;
const parked = new Map<string, Promise<BootstrapBody | null>>();

/** Отложить начатый старт и получить ключ, по которому его заберёт клиент. */
export function parkStart(result: Promise<BootstrapBody | null>): string {
  const key = randomBytes(16).toString("base64url");
  parked.set(key, result);
  const forget = () => {
    setTimeout(() => parked.delete(key), KEEP_AFTER_DONE_MS).unref();
  };
  result.then(forget, forget);
  return key;
}

/** Забрать отложенный старт: его ответ, если он есть и это ответ этому человеку; иначе null — нужен свой старт. */
export async function takeParkedStart(key: string | undefined, userId: string): Promise<BootstrapBody | null> {
  if (!key) return null;
  const result = parked.get(key);
  if (!result) return null;
  parked.delete(key);
  const body = await result.catch(() => null);
  return body && body.user.id === userId ? body : null;
}
