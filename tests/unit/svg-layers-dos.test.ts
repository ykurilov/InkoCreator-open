import { describe, expect, it } from "vitest";
import { applyLayerEdits, cleanSvg, findLayers, NO_EDITS, parseSvg, serializeSvg } from "@shared/svg-layers";
import { transformMatrix } from "@shared/svg-layers/layers";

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

describe("линейный разбор без ReDoS и квадратичных циклов", () => {
  const FAST_MS = 200;

  it("500 КБ <!> без [ разбираются линейно, а DOCTYPE с [...] по-прежнему пропускается", () => {
    const payload = `${fill("<!>", 500 * 1024)}${svg(`<rect width="2" height="2"/>`)}`;
    const { done, ms } = timed(payload);
    expect(done.ok).toBe(true);
    expect(ms).toBeLessThan(FAST_MS);

    const withDoctype = cleanSvg(`<!DOCTYPE svg [<!ENTITY a "b">]>${svg(`<rect id="ok" width="2" height="2"/>`)}`);
    expect(withDoctype.ok).toBe(true);
    if (withDoctype.ok) {
      expect(withDoctype.svg).not.toContain("DOCTYPE");
      expect(withDoctype.svg).toContain(`id="ok"`);
    }

    expect(parseSvg(`<!DOCTYPE svg [unclosed`)).toBeNull();
    expect(parseSvg(`<!DOCTYPE svg [closed] no-gt`)).toBeNull();
    // Не-XML пробелы (NBSP, form feed) внутри тега не должны зацикливать разбор.
    expect(() => parseSvg(`<svg\u00a0viewBox="0 0 10 10"><rect\fwidth="1" height="1"/></svg>`)).not.toThrow();
  });

  it("80 КБ пробелов в id не вешают nameFromId, обычные имена и суффиксы сохраняются", () => {
    const spaces = " ".repeat(80 * 1024);
    const rootWithText = parseSvg(svg(`<path id="q${spaces}q"/>`))!;
    const t1 = performance.now();
    const layers1 = findLayers(rootWithText);
    const ms1 = performance.now() - t1;
    expect(ms1).toBeLessThan(FAST_MS);
    expect(layers1[0]?.name.startsWith("Q")).toBe(true);

    const rootWithDigits = parseSvg(svg(`<path id="q${spaces}42"/>`))!;
    const t2 = performance.now();
    const layers2 = findLayers(rootWithDigits);
    const ms2 = performance.now() - t2;
    expect(ms2).toBeLessThan(FAST_MS);
    expect(layers2[0]?.name).toBe("Q");

    const ordinary = parseSvg(
      `<svg xmlns="http://www.w3.org/2000/svg"><path id="layer_12"/><path id="foo 2"/><path id="bar-3"/><path id="layer_"/><path id="   "/><path id="layer_hero_9"/></svg>`,
    )!;
    expect(findLayers(ordinary).map((l) => l.name)).toEqual(["12", "Foo", "Bar", "Слой 1", "Слой 2", "Персонаж"]);
  });

  it("60 КБ пробелов в style display:none не вешают isHidden, !important работает", () => {
    const spaces = " ".repeat(60 * 1024);

    const hiddenProbe = cleanSvg(svg(`<g id="a" style="display:none${spaces}!"><rect width="1" height="1"/></g>`));
    expect(hiddenProbe.ok).toBe(true);
    if (!hiddenProbe.ok) throw new Error(hiddenProbe.reason);
    const tHidden = performance.now();
    const hiddenLayers = findLayers(hiddenProbe.root);
    const msHidden = performance.now() - tHidden;
    expect(msHidden).toBeLessThan(FAST_MS);
    expect(hiddenLayers[0]?.hidden).toBe(false);

    const hiddenImportantProbe = cleanSvg(svg(`<g id="a" style="display:none${spaces}!important"><rect width="1" height="1"/></g>`));
    expect(hiddenImportantProbe.ok).toBe(true);
    if (!hiddenImportantProbe.ok) throw new Error(hiddenImportantProbe.reason);
    const tHiddenImp = performance.now();
    const hiddenImpLayers = findLayers(hiddenImportantProbe.root);
    expect(performance.now() - tHiddenImp).toBeLessThan(FAST_MS);
    expect(hiddenImpLayers[0]?.hidden).toBe(true);

    const ordinary = cleanSvg(
      `<svg xmlns="http://www.w3.org/2000/svg">` +
        `<g id="a" style="display:none !important"><rect width="1" height="1"/></g>` +
        `<g id="b" style="opacity:0.5; DISPLAY: NONE ! IMPORTANT"><rect width="1" height="1"/></g>` +
        `<g id="c" style="display:none!important"><rect width="1" height="1"/></g>` +
        `<g id="d" style="display:block !important"><rect width="1" height="1"/></g>` +
        `</svg>`,
    );
    expect(ordinary.ok).toBe(true);
    if (!ordinary.ok) throw new Error(ordinary.reason);
    expect(findLayers(ordinary.root).map((l) => l.hidden)).toEqual([true, true, true, false]);
  });

  it("60 КБ пробелов в style transform не вешают ownCssTransform, !important не дублируется", () => {
    const spaces = " ".repeat(60 * 1024);

    const transformProbe = cleanSvg(svg(`<g id="a" style="transform:translate(1px,1px)${spaces}!"><rect width="1" height="1"/></g>`));
    expect(transformProbe.ok).toBe(true);
    if (!transformProbe.ok) throw new Error(transformProbe.reason);
    const [layer] = findLayers(transformProbe.root);
    const tMove = performance.now();
    applyLayerEdits(transformProbe.root, { ...NO_EDITS, moves: { [layer!.key]: { x: 5, y: 6 } } });
    const msMove = performance.now() - tMove;
    expect(msMove).toBeLessThan(FAST_MS);

    const ordinary = cleanSvg(`<svg xmlns="http://www.w3.org/2000/svg"><g id="e" style="transform:rotate(15deg) !important"><rect width="1" height="1"/></g></svg>`);
    expect(ordinary.ok).toBe(true);
    if (!ordinary.ok) throw new Error(ordinary.reason);
    const [el] = findLayers(ordinary.root);
    const moved = serializeSvg(applyLayerEdits(ordinary.root, { ...NO_EDITS, moves: { [el!.key]: { x: 5, y: 6 } } }));
    expect(moved).toContain(`style="transform:translate(5px,6px) rotate(15deg) !important"`);
  });

  it("60 КБ пробелов в атрибуте transform не вешают transformMatrix", () => {
    const spaces = " ".repeat(60 * 1024);
    const tMatrix = performance.now();
    expect(transformMatrix(`${spaces}!`)).toBeNull();
    expect(performance.now() - tMatrix).toBeLessThan(FAST_MS);
    expect(transformMatrix("translate(10, 20),")).toBeNull();
    expect(transformMatrix("translate(10, 20) scale(2)")).toEqual([2, 0, 0, 2, 10, 20]);
  });
});
