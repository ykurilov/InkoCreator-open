import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// На телефоне наведение «залипает» после касания: правила :hover — только для устройств с наведением.

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

/** Селекторы с :hover вне @media (hover: hover). */
function hoverOutsideHoverMedia(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const stack: boolean[] = [];
  const found: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "{") {
      const prelude = text.slice(start, i).trim();
      const insideHover = stack.includes(true);
      if (prelude.startsWith("@media")) stack.push(/\(\s*hover\s*:\s*hover\s*\)/.test(prelude));
      else {
        if (prelude.includes(":hover") && !insideHover) found.push(prelude);
        stack.push(false);
      }
      start = i + 1;
    } else if (char === "}") {
      stack.pop();
      start = i + 1;
    } else if (char === ";") start = i + 1;
  }
  return found;
}

describe("стили наведения", () => {
  it.each(cssFiles(join(import.meta.dirname, "../../src")))("%s: :hover только внутри @media (hover: hover)", (file) => {
    expect(hoverOutsideHoverMedia(readFileSync(file, "utf8"))).toEqual([]);
  });
});
