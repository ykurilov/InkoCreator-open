import { readFileSync } from "node:fs";

// Какую сборку страницы раздаёт эта копия сервера: главный скрипт из её index.html (имя с хэшем меняется с каждой
// выкладкой). Поток событий называет его вкладкам, и вкладка со старым кодом понимает, что вышла новая версия.

/** Главный скрипт страницы — `src` первого `<script type="module">`; нет такого — null. */
export function clientEntryOf(html: string): string | null {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype=["']?module\b/i.test(tag)) continue;
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) return src;
  }
  return null;
}

/** Сборка в папке клиента (`dist/index.html`); файла нет — null (сервер без клиента, разработка). */
export function readClientBuild(indexPath = "./dist/index.html"): string | null {
  try {
    return clientEntryOf(readFileSync(indexPath, "utf8"));
  } catch {
    return null;
  }
}
