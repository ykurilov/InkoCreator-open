import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyLayerEdits, cleanSvg, findLayers, isUnchanged, NO_EDITS, serializeSvg, type SvgElement } from "@shared/svg-layers";

// Слои SVG: что редактор считает слоями, как их называет и как правки (сдвиг, скрыть, текст) ложатся в файл.

const rootOf = (text: string): SvgElement => {
  const done = cleanSvg(text);
  if (!done.ok) throw new Error(done.reason);
  return done.root;
};
const scene = () => rootOf(readFileSync("tests/fixtures/svg/scene.svg", "utf8"));
const logo = () => rootOf(readFileSync("tests/fixtures/svg/logo.svg", "utf8"));
const svg = (body: string) => rootOf(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`);

describe("слои", () => {
  it("сложная сцена: пять слоёв по порядку, названия из id по-русски", () => {
    const layers = findLayers(scene());
    expect(layers.map((layer) => layer.name)).toEqual(["Фон", "Персонаж", "Надписи", "Украшения", "Атмосфера"]);
    expect(layers.map((layer) => layer.id)).toEqual(["layer-background", "layer-character", "layer-text", "layer-decorations", "layer-atmosphere"]);
    expect(layers.every((layer) => !layer.hidden)).toBe(true);
  });

  it("тексты слоя надписей — каждая строка отдельно, tspan тоже", () => {
    const layers = findLayers(scene());
    const text = layers.find((layer) => layer.name === "Надписи")!;
    expect(text.texts.map((slot) => slot.text)).toEqual(["Лесная сказка", "Глава первая", "о храбром ёжике"]);
    const others = layers.filter((layer) => layer !== text);
    expect(others.every((layer) => layer.texts.length === 0)).toBe(true);
  });

  it("логотип из одних путей: каждый путь — слой; без id — по виду", () => {
    expect(findLayers(logo()).map((layer) => layer.name)).toEqual(["Ring", "Фигура 1", "Фигура 2"]);
  });

  it("одна общая группа-обёртка — слоями считается то, что внутри неё", () => {
    const layers = findLayers(svg(`<defs><linearGradient id="g"/></defs><g id="art"><g id="layer-bg"/><g id="layer-logo"/><text>Привет, мир</text></g>`));
    expect(layers.map((layer) => layer.name)).toEqual(["Фон", "Логотип", "«Привет, мир»"]);
  });

  it("не рисующее верхнего уровня (defs, style, title, градиенты, маски) — не слои", () => {
    const layers = findLayers(svg(`<title>Заголовок</title><style>.a{fill:red}</style><mask id="m"/><linearGradient id="g"/><rect width="1" height="1"/>`));
    expect(layers.map((layer) => layer.name)).toEqual(["Фигура"]);
  });

  it("скрытый в файле слой — в списке, помечен скрытым", () => {
    const layers = findLayers(svg(`<g id="layer-fx" display="none"/><g id="layer-bg" style="opacity:.5;display: none"/><g id="layer-text"/>`));
    expect(layers.map((layer) => layer.hidden)).toEqual([true, true, false]);
  });

  it("одинаковые названия различаются номером", () => {
    expect(findLayers(svg(`<g id="layer-text-1"/><g id="layer-text-2"/>`)).map((layer) => layer.name)).toEqual(["Надписи 1", "Надписи 2"]);
  });

  it("пустой файл — слоёв нет", () => {
    expect(findLayers(svg(`<defs/>`))).toEqual([]);
  });
});

describe("правки", () => {
  it("сдвиг, скрыть и текст ложатся в файл; исходное дерево не меняется", () => {
    const root = scene();
    const before = serializeSvg(root);
    const [background, character, text] = findLayers(root);
    const edited = applyLayerEdits(root, {
      moves: { [character!.key]: { x: 40, y: -12.5 } },
      hidden: { [background!.key]: true },
      texts: { [text!.texts[0]!.key]: "Зимняя сказка", [text!.texts[2]!.key]: "о <храбром> & добром ёжике" },
    });
    expect(serializeSvg(root)).toBe(before);

    const out = serializeSvg(edited);
    expect(out).toMatch(/<g id="layer-character" mask="url\(#hero-mask\)" transform="translate\(40 -12\.5\)" style="transform:translate\(40px,-12\.5px\) !important">/);
    expect(out).toContain(`<g id="layer-background" display="none" style="display:none !important">`);
    expect(out).toContain(">Зимняя сказка</text>");
    expect(out).toContain("<tspan>Глава первая</tspan>");
    expect(out).toContain("о &lt;храбром&gt; &amp; добром ёжике</tspan>");

    const again = findLayers(rootOf(out));
    expect(again.map((layer) => layer.hidden)).toEqual([true, false, false, false, false]);
    expect(again[2]!.texts.map((slot) => slot.text)).toEqual(["Зимняя сказка", "Глава первая", "о <храбром> & добром ёжике"]);
  });

  it("сдвиг слоя со своим transform — перед ним, в системе координат родителя", () => {
    const root = svg(`<g id="layer-logo" transform="scale(2)"><rect width="1" height="1"/></g>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, moves: { [layer!.key]: { x: 3, y: 4 } } }));
    expect(out).toContain(`transform="translate(3 4) scale(2)"`);
  });

  it("показать скрытый в файле слой — убирается и display из style", () => {
    const root = svg(`<g id="layer-fx" style="opacity:.5;display:none" display="none"/>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, hidden: { [layer!.key]: false } }));
    expect(out).toContain(`<g id="layer-fx" style="opacity:.5;display:inline !important;visibility:visible !important"/>`);
    expect(findLayers(rootOf(out))[0]!.hidden).toBe(false);
  });

  it("без правок — то же самое; нулевой сдвиг и прежняя видимость — не правка", () => {
    const root = scene();
    const [background, character, text] = findLayers(root);
    expect(serializeSvg(applyLayerEdits(root, NO_EDITS))).toBe(serializeSvg(root));
    expect(isUnchanged(root, NO_EDITS)).toBe(true);
    expect(
      isUnchanged(root, {
        moves: { [character!.key]: { x: 0, y: 0 } },
        hidden: { [background!.key]: false },
        texts: { [text!.texts[0]!.key]: "Лесная сказка" },
      }),
    ).toBe(true);
    expect(isUnchanged(root, { ...NO_EDITS, moves: { [character!.key]: { x: 1, y: 0 } } })).toBe(false);
  });
});

describe("правка сильнее стилей файла", () => {
  const styleOf = (out: string, id: string) => new RegExp(`<g id="${id}"[^>]*style="([^"]*)"`).exec(out)?.[1] ?? "";

  it("скрыть слой со своим style=\"display:…\" — display:none с приоритетом в style", () => {
    const root = svg(`<g id="layer-fx" style="opacity:.5;display:inline"><rect width="1" height="1"/></g><g id="layer-bg"><rect width="1" height="1"/></g>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, hidden: { [layer!.key]: true } }));
    const style = styleOf(out, "layer-fx");
    expect(style).toMatch(/(^|;)display:none !important(;|$)/);
    expect(style).not.toMatch(/display:inline/);
    expect(style).toContain("opacity:.5");
    expect(findLayers(rootOf(out))[0]!.hidden).toBe(true);
  });

  it("показать спрятанный слой — с приоритетом: правило <style> его больше не прячет", () => {
    const root = svg(`<g id="layer-fx" style="display:none" visibility="hidden"><rect width="1" height="1"/></g><g id="layer-bg"><rect width="1" height="1"/></g>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, hidden: { [layer!.key]: false } }));
    const style = styleOf(out, "layer-fx");
    expect(style).toMatch(/display:inline !important/);
    expect(style).toMatch(/visibility:visible !important/);
  });

  it("сдвиг слоя с transform в style — сдвиг перед ним, с приоритетом; атрибут тоже сдвинут", () => {
    const root = svg(`<g id="layer-logo" transform="scale(3)" style="transform:rotate(10deg) scale(2)"><rect width="1" height="1"/></g><g id="layer-bg"><rect width="1" height="1"/></g>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, moves: { [layer!.key]: { x: 3, y: 4 } } }));
    expect(styleOf(out, "layer-logo")).toBe("transform:translate(3px,4px) rotate(10deg) scale(2) !important");
    expect(out).toContain(`transform="translate(3 4) scale(3)"`);
  });

  it("сдвиг слоя с transform только в атрибуте — тот же transform в style, переведённый в CSS", () => {
    const root = svg(`<g id="layer-logo" transform="translate(5,6) rotate(90 1 1) scale(2)"><rect width="1" height="1"/></g><g id="layer-bg"><rect width="1" height="1"/></g>`);
    const [layer] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, moves: { [layer!.key]: { x: 3, y: 4 } } }));
    expect(styleOf(out, "layer-logo")).toBe("transform:translate(3px,4px) matrix(0,2,-2,0,7,6) !important");
  });

  it("правки проходят повторную вычистку без изменений", () => {
    const root = svg(`<g id="layer-logo" transform="skewX(10)" style="fill:red"><rect width="1" height="1"/></g><g id="layer-bg" style="display:inline"><rect width="1" height="1"/></g>`);
    const [logo, bg] = findLayers(root);
    const out = serializeSvg(applyLayerEdits(root, { ...NO_EDITS, moves: { [logo!.key]: { x: 1.5, y: -2 } }, hidden: { [bg!.key]: true } }));
    const again = cleanSvg(out);
    expect(again.ok && again.svg).toBe(out);
  });
});
