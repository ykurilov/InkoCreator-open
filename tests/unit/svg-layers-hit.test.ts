import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { attrOf, cleanSvg, elementChildren, findLayers, NO_EDITS, type SvgElement } from "@shared/svg-layers";
import { moveLayer, toggleLayer } from "@/features/viewer/svg-layers/edits";
import { alphaNear, hitMapOf, hitTree, pickLayer, viewOf, type HitMap } from "@/features/viewer/svg-layers/hit-map";

// Выбор слоя касанием — по видимым пикселям, а не по рамке: у Nano Banana 3 персонаж — картинка на весь холст под маской,
// и касание фона не должно хватать персонажа. Карта прозрачности слоя рисуется в браузере; здесь — чистая логика по ней.

const rootOf = (text: string): SvgElement => {
  const done = cleanSvg(text);
  if (!done.ok) throw new Error(done.reason);
  return done.root;
};
const scene = () => rootOf(readFileSync("tests/fixtures/svg/scene.svg", "utf8"));

/** Карта 10×10 на холст 100×100: непрозрачно там, где fill(x, y) — 255. */
function mapOf(fill: (x: number, y: number) => number): HitMap {
  const alpha = new Uint8Array(100);
  for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) alpha[y * 10 + x] = fill(x, y);
  return hitMapOf(alpha, 10, 10, { x: 0, y: 0, width: 100, height: 100 });
}

describe("карта прозрачности слоя", () => {
  it("холст берётся из viewBox, без него — из ширины и высоты", () => {
    expect(viewOf(scene())).toEqual({ x: 0, y: 0, width: 1024, height: 768 });
    expect(viewOf(rootOf(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><path d="M0 0h1v1z"/></svg>`))).toEqual({ x: 0, y: 0, width: 300, height: 200 });
    expect(viewOf(rootOf(`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>`))).toBeNull();
  });

  it("для карты слоя остаются defs и сам слой; холст — точно под размер карты", () => {
    const root = scene();
    const layers = findLayers(root);
    const character = layers.find((layer) => layer.id === "layer-character")!;
    const tree = hitTree(root, layers, character.key, { width: 320, height: 240 });
    expect(elementChildren(tree).map((child) => child.name + (attrOf(child, "id") ? `#${attrOf(child, "id")}` : ""))).toEqual(["defs", "g#layer-character"]);
    expect([attrOf(tree, "width"), attrOf(tree, "height"), attrOf(tree, "viewBox"), attrOf(tree, "preserveAspectRatio")]).toEqual(["320", "240", "0 0 1024 768", "none"]);
  });

  it("видимые границы — по непрозрачным пикселям, в единицах холста", () => {
    expect(mapOf((x, y) => (x >= 2 && x <= 4 && y >= 6 ? 255 : 0)).bounds).toEqual({ x: 20, y: 60, width: 30, height: 40 });
    expect(mapOf(() => 0).bounds).toBeNull();
  });

  it("прозрачность рядом с точкой — наибольшая в круге касания", () => {
    const map = mapOf((x, y) => (x === 5 && y === 5 ? 200 : 0));
    expect(alphaNear(map, { x: 55, y: 55 }, 0)).toBe(200);
    expect(alphaNear(map, { x: 75, y: 55 }, 0)).toBe(0);
    expect(alphaNear(map, { x: 75, y: 55 }, 20)).toBe(200);
    expect(alphaNear(map, { x: -5, y: 500 }, 0)).toBe(0);
  });
});

describe("выбор слоя касанием", () => {
  const root = scene();
  const layers = findLayers(root);
  const [background, character, text] = layers;
  // Фон — весь холст; персонаж — пятно в середине (как у маски); надписи — полоса сверху, полупрозрачная дымка — весь холст.
  const maps = new Map<string, HitMap | null>([
    [background!.key, mapOf(() => 255)],
    [character!.key, mapOf((x, y) => (x >= 4 && x <= 5 && y >= 4 && y <= 6 ? 255 : 0))],
    [text!.key, mapOf((_x, y) => (y === 0 ? 255 : 0))],
    [layers[3]!.key, mapOf(() => 0)],
    [layers[4]!.key, mapOf(() => 20)],
  ]);
  const pick = (point: { x: number; y: number }, edits = NO_EDITS, fallback = () => false) =>
    pickLayer({ layers, maps, edits, point, radius: 0, fallback })?.key ?? null;

  it("касание мимо маски персонажа выбирает фон, а не персонажа на весь холст", () => {
    expect(pick({ x: 10, y: 80 })).toBe(background!.key);
    expect(pick({ x: 45, y: 50 })).toBe(character!.key);
    expect(pick({ x: 45, y: 5 })).toBe(text!.key);
  });

  it("бледная дымка сверху не перехватывает касание у того, что под ней", () => {
    expect(pick({ x: 45, y: 50 })).toBe(character!.key);
  });

  it("сдвинутый слой ловится там, куда его сдвинули", () => {
    const moved = moveLayer(NO_EDITS, character!.key, 30, 0);
    expect(pick({ x: 45, y: 50 }, moved)).toBe(background!.key);
    expect(pick({ x: 75, y: 50 }, moved)).toBe(character!.key);
  });

  it("спрятанный слой не ловится", () => {
    expect(pick({ x: 45, y: 50 }, toggleLayer(NO_EDITS, character!))).toBe(background!.key);
  });

  it("нет карты — слой решает запасная проверка; не попало никуда — ничего", () => {
    const withoutCharacter = new Map(maps);
    withoutCharacter.set(character!.key, null);
    const byBox = (layer: { key: string }) => layer.key === character!.key;
    expect(pickLayer({ layers, maps: withoutCharacter, edits: NO_EDITS, point: { x: 10, y: 80 }, radius: 0, fallback: byBox })?.key).toBe(character!.key);
    const empty = new Map(layers.map((layer) => [layer.key, mapOf(() => 0)]));
    expect(pickLayer({ layers, maps: empty, edits: NO_EDITS, point: { x: 10, y: 80 }, radius: 0, fallback: () => false })).toBeNull();
  });
});
