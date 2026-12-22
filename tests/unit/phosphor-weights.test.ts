import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { keepPhosphorWeights } from "../../scripts/phosphor-weights.ts";

const require = createRequire(import.meta.url);
// Карта exports пакета не пускает в dist/defs напрямую: идём от его входного файла (он лежит в dist).
const phosphorDist = dirname(require.resolve("@phosphor-icons/react"));
const iconDefs = (name: string) => readFileSync(join(phosphorDist, "defs", `${name}.es.js`), "utf8");
const weightsOf = (code: string) => [...code.matchAll(/^  \[\n    "(\w+)",/gm)].map((match) => match[1]);

describe("вырезание начертаний Phosphor", () => {
  it("оставляет только regular и fill, рисунок нужных начертаний не трогает", () => {
    const original = iconDefs("Check");
    expect(weightsOf(original)).toEqual(["bold", "duotone", "fill", "light", "regular", "thin"]);
    const stripped = keepPhosphorWeights(original);
    expect(weightsOf(stripped)).toEqual(["fill", "regular"]);
    const regularPath = /"regular",\n[^\n]*d: "([^"]+)"/.exec(original)?.[1];
    expect(regularPath).toBeTruthy();
    expect(stripped).toContain(regularPath);
    expect(stripped.length).toBeLessThan(original.length / 2);
  });

  it("файл чужого вида возвращает без изменений", () => {
    const code = "export default new Map();";
    expect(keepPhosphorWeights(code)).toBe(code);
  });
});
