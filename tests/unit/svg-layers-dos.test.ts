import { describe, expect, it } from "vitest";
import { cleanSvg } from "@shared/svg-layers";

// Вычистка «Слоёв» не должна вставать от одного злого файла: сервер чистит присланное в том же процессе, что отвечает
// всем. Каждый вход — около 5 МБ (честная сцена с картинками того же размера) и должен проходить за доли секунды.

const MB5 = 5 * 1024 * 1024;
/** Запас на медленную машину: квадратичный перебор на 5 МБ — это минуты, а не секунда. */
const LIMIT_MS = 1500;

const svg = (body: string, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attrs}>${body}<rect width="1" height="1"/></svg>`;
const fill = (unit: string, bytes = MB5) => unit.repeat(Math.ceil(bytes / unit.length));

function timed(text: string) {
  const started = performance.now();
  const done = cleanSvg(text);
  return { done, ms: performance.now() - started };
}

describe("злой файл не вешает вычистку", () => {
  it.each<[string, string]>([
    ["<style> без фигурных скобок", svg(`<style>${fill("a ")}</style>`)],
    ["<style> из открытых комментариев /*", svg(`<style>${fill("/*")}</style>`)],
    ["<style> из url( без закрывающей скобки", svg(`<style>a{fill:${fill("url(")}}</style>`)],
    ["<style> из @import без точки с запятой", svg(`<style>${fill("@import ")}</style>`)],
    ["style=\"…\" из открытых комментариев", svg(`<rect style="${fill("/*")}"/>`)],
    ["style=\"…\" из url( без скобки", svg(`<rect style="fill:${fill("url(")}"/>`)],
    ["атрибут из url( без скобки", svg(`<rect fill="${fill("url(")}"/>`)],
    ["тысячи разных атрибутов у одного элемента", svg(`<rect ${Array.from({ length: MB5 / 10 }, (_, i) => `a${i}=""`).join(" ")}/>`)],
    ["один атрибут, повторённый много раз", svg(`<rect ${fill('a="" ')}/>`)],
  ])("%s — быстро", (_name, text) => {
    expect(text.length).toBeGreaterThanOrEqual(MB5 * 0.9);
    const { ms } = timed(text);
    expect(ms).toBeLessThan(LIMIT_MS);
  });

  // Чуть меньше пределов размера стилей: здесь их разбирают целиком, и перебор с возвратами был бы виден.
  const UNDER_SHEET = 250 * 1024;
  const UNDER_ATTR = 60 * 1024;
  it.each<[string, string]>([
    ["<style> без фигурных скобок", svg(`<style>${fill("a ", UNDER_SHEET)}</style>`)],
    ["<style> из открытых комментариев /*", svg(`<style>${fill("/*", UNDER_SHEET)}</style>`)],
    ["<style> из url( без закрывающей скобки", svg(`<style>a{fill:${fill("url(", UNDER_SHEET)}}</style>`)],
    ["<style> из открытых блоков @media{", svg(`<style>${fill("@media{", UNDER_SHEET)}</style>`)],
    ["style=\"…\" из открытых комментариев", svg(`<rect style="${fill("/*", UNDER_ATTR)}"/>`)],
    ["style=\"…\" из url( без скобки", svg(`<rect style="fill:${fill("url(", UNDER_ATTR)}"/>`)],
  ])("%s чуть меньше предела — быстро и разобрано", (_name, text) => {
    const { done, ms } = timed(text);
    expect(done.ok).toBe(true);
    expect(ms).toBeLessThan(LIMIT_MS / 5);
  });

  it("у элемента больше разрешённого числа атрибутов — файл не принимается как слишком сложный", () => {
    const { done } = timed(svg(`<rect ${Array.from({ length: 5000 }, (_, i) => `a${i}=""`).join(" ")}/>`));
    expect(done).toMatchObject({ ok: false, reason: "too_complex" });
  });

  it("слишком большая таблица стилей выбрасывается, рисунок остаётся", () => {
    const { done } = timed(svg(`<style>${fill("rect{fill:red}", 2 * 1024 * 1024)}</style>`));
    expect(done.ok).toBe(true);
    if (done.ok) {
      expect(done.svg).not.toContain("<style");
      expect(done.svg).toContain("<rect");
    }
  });
});
