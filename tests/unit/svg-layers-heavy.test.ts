import { describe, expect, it } from "vitest";
import { cleanSvg } from "@shared/svg-layers";

// Вычищенный файл рисует и сервер (превью при сохранении), и браузер. Числа фильтров, от которых отрисовка встаёт, и
// use, раскрывающиеся в миллиарды копий, не проходят.

const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}<rect width="1" height="1"/></svg>`;

describe("тяжёлые для отрисовки места ограничены", () => {
  const out = (text: string) => {
    const done = cleanSvg(text);
    if (!done.ok) throw new Error(done.reason);
    return done.svg;
  };

  it("огромный radius у feMorphology и numOctaves у feTurbulence — прочь, обычные — остаются", () => {
    const text = out(
      svg(
        `<filter id="f"><feMorphology radius="5000"/><feMorphology radius="4 3"/><feTurbulence numOctaves="1000"/><feTurbulence numOctaves="3"/><feConvolveMatrix order="200" kernelMatrix="1"/></filter>`,
      ),
    );
    expect(text).not.toContain(`radius="5000"`);
    expect(text).toContain(`radius="4 3"`);
    expect(text).not.toContain(`numOctaves="1000"`);
    expect(text).toContain(`numOctaves="3"`);
    expect(text).not.toContain(`order="200"`);
  });

  it("use, раскрывающиеся в миллиарды копий, — файл не принимается", () => {
    // Каждый уровень — 10 ссылок на предыдущий: 10^9 копий одного круга.
    let defs = `<g id="l0"><circle r="1"/></g>`;
    for (let level = 1; level <= 9; level++) defs += `<g id="l${level}">${`<use href="#l${level - 1}"/>`.repeat(10)}</g>`;
    expect(cleanSvg(svg(`<defs>${defs}</defs><use href="#l9"/>`))).toMatchObject({ ok: false, reason: "too_complex" });
  });

  it("use по кругу и обычные цепочки use — не ломают вычистку", () => {
    expect(cleanSvg(svg(`<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/>`)).ok).toBe(true);
    expect(cleanSvg(svg(`<defs><circle id="c" r="1"/><g id="d"><use href="#c"/><use href="#c" x="2"/></g></defs><use href="#d"/><use href="#d" y="2"/>`)).ok).toBe(true);
  });
});
