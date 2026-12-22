import { describe, expect, it } from "vitest";
import { attrOf, cleanSvg, findLayers, type SvgElement } from "@shared/svg-layers";
import { framedRoot } from "@/features/viewer/svg-layers/frame";
import { hitTree } from "@/features/viewer/svg-layers/hit-map";

// Корень рисунка в окне «Слои»: размер и обрезку задаёт только редактор. Свои width, style, overflow и transform корня
// (и правила <style> про svg) не выводят рисунок за рамку окна.

const rootOf = (text: string): SvgElement => {
  const done = cleanSvg(text);
  if (!done.ok) throw new Error(done.reason);
  return done.root;
};
const greedy = () =>
  rootOf(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="5000" height="5000" overflow="visible" transform="scale(9)" style="width:9999px;position:fixed;overflow:visible" class="big" id="root"><rect width="1" height="1"/><circle r="1"/></svg>`,
  );
const declarations = (style: string | undefined) => new Map((style ?? "").split(";").filter(Boolean).map((part) => part.split(":").map((s) => s.trim()) as [string, string]));

describe("рамка корня", () => {
  it("живая копия: свои размер, обрезка, сдвиг и style корня — прочь, вместо них — рамка редактора с приоритетом", () => {
    const root = framedRoot(greedy());
    for (const name of ["width", "height", "overflow", "transform"]) expect(attrOf(root, name)).toBeUndefined();
    const style = declarations(attrOf(root, "style"));
    expect(style.get("width")).toBe("100% !important");
    expect(style.get("height")).toBe("100% !important");
    expect(style.get("overflow")).toBe("hidden !important");
    expect(style.get("position")).toBe("static !important");
    expect(style.get("transform")).toBe("none !important");
    expect(attrOf(root, "style")).not.toContain("9999");
    expect([attrOf(root, "viewBox"), attrOf(root, "id"), attrOf(root, "class")]).toEqual(["0 0 10 10", "root", "big"]);
  });

  it("карта касаний: размер карты — в пикселях, свой style корня не мешает", () => {
    const root = greedy();
    const tree = hitTree(root, findLayers(root), findLayers(root)[0]!.key, { width: 64, height: 64 });
    expect([attrOf(tree, "width"), attrOf(tree, "height"), attrOf(tree, "overflow"), attrOf(tree, "transform")]).toEqual(["64", "64", undefined, undefined]);
    const style = declarations(attrOf(tree, "style"));
    expect(style.get("width")).toBe("64px !important");
    expect(style.get("height")).toBe("64px !important");
    expect(attrOf(tree, "style")).not.toContain("9999");
  });
});
