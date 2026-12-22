import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanSvg, findLayers, NO_EDITS, SVG_NAMESPACE, type SvgElement, type SvgNode } from "@shared/svg-layers";
import { layerChanged, moveLayer, setLayerText, toggleLayer } from "@/features/viewer/svg-layers/edits";
import { matchesCleanTree, type DomNode } from "@/features/viewer/svg-layers/dom-check";

// Окно «Слои» в просмотре: правки слоёв (сдвиг копится, глаз, текст) и вторая проверка файла в браузере — разобранное
// браузером дерево должно совпасть с нашим вычищенным, иначе файл не встраивается.

const rootOf = (text: string): SvgElement => {
  const done = cleanSvg(text);
  if (!done.ok) throw new Error(done.reason);
  return done.root;
};
const scene = () => rootOf(readFileSync("tests/fixtures/svg/scene.svg", "utf8"));

describe("правки слоёв", () => {
  it("сдвиг копится, глаз переключает от того, что сейчас, текст пишется в свою строку", () => {
    const root = scene();
    const [background, character, text] = findLayers(root);
    let edits = moveLayer(NO_EDITS, character!.key, 10, -5);
    edits = moveLayer(edits, character!.key, 2.5, 5);
    expect(edits.moves[character!.key]).toEqual({ x: 12.5, y: 0 });
    edits = toggleLayer(edits, background!);
    expect(edits.hidden[background!.key]).toBe(true);
    edits = toggleLayer(edits, background!);
    expect(edits.hidden[background!.key]).toBe(false);
    edits = setLayerText(edits, text!.texts[0]!.key, "Зимняя сказка");
    expect(edits.texts[text!.texts[0]!.key]).toBe("Зимняя сказка");
    expect(NO_EDITS).toEqual({ moves: {}, hidden: {}, texts: {} });
  });

  it("слой помечен изменённым, только пока правка что-то меняет", () => {
    const root = scene();
    const [background, character, text] = findLayers(root);
    expect(layerChanged(root, NO_EDITS, character!)).toBe(false);
    expect(layerChanged(root, moveLayer(NO_EDITS, character!.key, 3, 0), character!)).toBe(true);
    expect(layerChanged(root, moveLayer(moveLayer(NO_EDITS, character!.key, 3, 0), character!.key, -3, 0), character!)).toBe(false);
    expect(layerChanged(root, toggleLayer(toggleLayer(NO_EDITS, background!), background!), background!)).toBe(false);
    expect(layerChanged(root, setLayerText(NO_EDITS, text!.texts[1]!.key, "Глава вторая"), text!)).toBe(true);
    expect(layerChanged(root, setLayerText(NO_EDITS, text!.texts[1]!.key, "Глава первая"), text!)).toBe(false);
  });
});

/** Узел «как у браузера», который тест может испортить. */
type FakeDom = DomNode & { attributes?: { name: string; value: string }[]; childNodes?: FakeDom[] };

/** Дерево «как у браузера» из нашего: то, что вернул бы DOMParser на чистый файл. */
function domOf(element: SvgElement): FakeDom {
  return {
    nodeType: 1,
    namespaceURI: SVG_NAMESPACE,
    localName: element.name,
    attributes: element.attrs.map(([name, value]) => ({ name, value })),
    childNodes: element.children.map((child: SvgNode): FakeDom => (child.type === "text" ? { nodeType: 3, textContent: child.value } : domOf(child))),
    textContent: "",
  };
}

const elementAtPath = (node: FakeDom, path: number[]): FakeDom =>
  path.reduce((current, index) => current.childNodes!.filter((child) => child.nodeType === 1)[index]!, node);

describe("вторая проверка в браузере", () => {
  it("тот же файл — совпадает", () => {
    const root = scene();
    expect(matchesCleanTree(domOf(root), root)).toBe(true);
  });

  it.each<[string, (dom: FakeDom) => void]>([
    ["лишний обработчик", (dom) => elementAtPath(dom, [1]).attributes!.push({ name: "onclick", value: "alert(1)" })],
    ["подменённая ссылка", (dom) => {
      const use = elementAtPath(dom, [2, 0]);
      use.attributes = use.attributes!.map((attr) => (attr.name === "href" ? { name: "href", value: "https://evil.example/x.svg#a" } : attr));
    }],
    ["скрипт вместо группы", (dom) => Object.assign(elementAtPath(dom, [3]), { localName: "script" })],
    ["чужое пространство имён", (dom) => Object.assign(elementAtPath(dom, [3]), { namespaceURI: "http://www.w3.org/1999/xhtml" })],
    ["лишний элемент", (dom) => elementAtPath(dom, [3]).childNodes!.push({ nodeType: 1, namespaceURI: SVG_NAMESPACE, localName: "rect", attributes: [], childNodes: [], textContent: "" })],
    ["комментарий", (dom) => dom.childNodes!.push({ nodeType: 8, textContent: "x" })],
    ["@import в стиле", (dom) => dom.childNodes!.unshift({ nodeType: 1, namespaceURI: SVG_NAMESPACE, localName: "style", attributes: [], childNodes: [{ nodeType: 3, textContent: "@import url(https://evil.example/a.css);" }], textContent: "@import url(https://evil.example/a.css);" })],
    ["ошибка разбора", (dom) => Object.assign(dom, { localName: "parsererror" })],
  ])("расходится — отказ: %s", (_name, spoil) => {
    const root = scene();
    const dom = domOf(root);
    spoil(dom);
    expect(matchesCleanTree(dom, root)).toBe(false);
  });
});
