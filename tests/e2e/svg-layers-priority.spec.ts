import { expect, test } from "@playwright/test";
import { applyLayerEdits, cleanSvg, findLayers, NO_EDITS, serializeSvg } from "@shared/svg-layers";

// Правки «Слоёв» (скрыть, показать, сдвинуть) должны действовать в браузере, даже если style слоя или правила <style>
// файла с !important говорят обратное. Строки правок — в unit; здесь — что браузер их слушается.

const FILE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
<style>#a{transform:none!important}#b{display:none!important}#c{display:inline!important;visibility:visible!important}</style>
<g id="a" style="transform:translate(10px,0px)"><rect width="10" height="10"/></g>
<g id="b" style="display:none"><rect x="50" width="10" height="10"/></g>
<g id="c" style="display:inline"><rect y="50" width="10" height="10"/></g>
</svg>`;

test("правки слоёв сильнее стилей файла", async ({ page }) => {
  const clean = cleanSvg(FILE);
  if (!clean.ok) throw new Error(clean.reason);
  const [a, b, c] = findLayers(clean.root);
  expect(b!.hidden).toBe(true);
  const edited = serializeSvg(applyLayerEdits(clean.root, { ...NO_EDITS, moves: { [a!.key]: { x: 5, y: 7 } }, hidden: { [b!.key]: false, [c!.key]: true } }));
  await page.setContent(`<body style="margin:0">${edited}</body>`);

  const look = (id: string) =>
    page.locator(`#${id}`).evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { display: getComputedStyle(element).display, x: rect.x, y: rect.y };
    });
  expect(await look("a")).toMatchObject({ x: 15, y: 7 });
  expect((await look("b")).display).not.toBe("none");
  expect((await look("c")).display).toBe("none");
});
