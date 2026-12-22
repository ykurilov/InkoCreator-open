import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanSvg, SVG_LAYERS_MAX_BYTES } from "@shared/svg-layers";

// Вычистка SVG для «Слоёв» (редактор слоёв SVG в просмотре): файл от модели встраивается в страницу, поэтому из него
// убирается всё, что может исполниться или сходить в сеть. То же правило — на сервере при сохранении.

const clean = (text: string) => {
  const done = cleanSvg(text);
  if (!done.ok) throw new Error(`не вычистился: ${done.reason}`);
  return done.svg;
};
const svg = (body: string, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attrs}>${body}</svg>`;
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("вредное вычищается", () => {
  it("скрипты — любым регистром и с приставкой пространства имён", () => {
    const out = clean(svg(`<script>alert(1)</script><SCRIPT>alert(2)</SCRIPT><svg:script>alert(3)</svg:script><rect width="1" height="1"/>`));
    expect(out).not.toMatch(/script|alert/i);
    expect(out).toContain("<rect");
  });

  it("обработчики on* у корня и у фигур", () => {
    const out = clean(svg(`<rect width="1" height="1" onclick="alert(1)" ONMOUSEOVER="alert(2)"/>`, ` onload="alert(3)"`));
    expect(out).not.toMatch(/on\w+=|alert/i);
  });

  it("foreignObject с HTML внутри и прочие чужие элементы", () => {
    const out = clean(svg(`<foreignObject width="10" height="10"><iframe src="https://evil.example"></iframe><img src="x" onerror="alert(1)"/></foreignObject><audio src="https://evil.example/a.mp3"/><circle r="1"/>`));
    expect(out).not.toMatch(/foreignObject|iframe|onerror|audio|evil/i);
    expect(out).toContain("<circle");
  });

  it("анимации, которые могут подменить ссылку", () => {
    const out = clean(svg(`<a><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="href" to="javascript:alert(2)"/><rect width="1" height="1"/></a>`));
    expect(out).not.toMatch(/animate|<set|javascript/i);
    expect(out).toContain("<rect");
  });

  it("ссылка-переход становится группой без адреса, содержимое остаётся", () => {
    const out = clean(svg(`<a href="javascript:alert(1)" xlink:href="https://evil.example"><rect id="r" width="1" height="1"/></a>`));
    expect(out).not.toMatch(/<a[\s>]|javascript|evil/i);
    expect(out).toMatch(/<g><rect id="r"/);
  });

  it("внешние картинки и ссылки — убраны, data:image и свои #id — остаются", () => {
    const out = clean(
      svg(
        `<image href="https://evil.example/x.png" width="1" height="1"/>` +
          `<image xlink:href="javascript:alert(1)" width="1" height="1"/>` +
          `<image href="data:text/html;base64,PHNjcmlwdD4=" width="1" height="1"/>` +
          `<image href="${PNG}" width="1" height="1"/>` +
          `<use href="https://evil.example/s.svg#x"/><use href="#ok"/>` +
          `<filter id="f"><feImage href="https://evil.example/f.png"/></filter>`,
      ),
    );
    expect(out).not.toMatch(/evil|javascript|text\/html/);
    expect(out).toContain(`href="${PNG}"`);
    expect(out).toContain(`<use href="#ok"/>`);
  });

  it("ссылка, спрятанная за кодами символов", () => {
    const out = clean(svg(`<image href="&#106;avascript:alert(1)" width="1" height="1"/><use href="&#x68;ttps://evil.example/a#b"/>`));
    expect(out).not.toMatch(/javascript|evil|&#/i);
  });

  it("url() в атрибутах — только на свои #id", () => {
    const out = clean(svg(`<rect fill="url(https://evil.example/p#a)" stroke="url(#ok)" filter="url( 'https://evil.example/f' )" width="1" height="1"/>`));
    expect(out).not.toMatch(/evil|filter=/);
    expect(out).toContain(`stroke="url(#ok)"`);
  });

  it("стили: без @import, внешних url и хитрых функций; свои url(#id) остаются", () => {
    const out = clean(
      svg(
        `<style>@import url(https://evil.example/a.css); @import "https://evil.example/b.css"; .a{fill:url(https://evil.example/p)} .b{fill:url(#sun)} .c{background-image:image-set("https://evil.example/i.png" 1x)}</style>` +
          `<rect class="a" style="fill:red; background:url(//evil.example/x); behavior:url(x.htc)" width="1" height="1"/>`,
      ),
    );
    expect(out).not.toMatch(/evil|@import|image-set|behavior/i);
    expect(out).toContain("url(#sun)");
    expect(out).toContain(`style="fill:red"`);
  });

  it("стиль с обратной косой чертой (обход через коды CSS) убирается целиком", () => {
    const out = clean(svg(`<style>.a{fill:\\75 rl(https://evil.example/p)}</style><rect style="fill:\\75 rl(//evil.example)" width="1" height="1"/>`));
    expect(out).not.toMatch(/evil|<style/);
  });

  it("DOCTYPE с сущностями не раскрывается (бомба сущностей)", () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>` + svg(`<text>&lol2;</text>`);
    const out = clean(bomb);
    expect(out).not.toMatch(/DOCTYPE|ENTITY|lollol/);
    expect(out).toContain("&amp;lol2;");
  });

  it("комментарии и инструкции разбора убраны, CDATA — обычный текст", () => {
    const out = clean(`<?xml-stylesheet href="https://evil.example/s.css"?>` + svg(`<!-- <script>alert(1)</script> --><text><![CDATA[<script>alert(2)</script>]]></text>`));
    expect(out).not.toMatch(/evil|<!--|<script/);
    expect(out).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
  });

  it("кавычки и угловые скобки в значениях не вырываются из атрибута", () => {
    const out = clean(svg(`<rect id='a"><script>alert(1)</script>' width="1" height="1"/>`));
    expect(out).not.toContain("<script");
    expect(out).toContain(`id="a&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"`);
  });

  it("xml:base и чужие пространства имён убраны, у корня — свои", () => {
    const out = clean(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:ev="http://www.w3.org/2001/xml-events" xml:base="https://evil.example/" ev:event="click"><rect width="1" height="1"/></svg>`);
    expect(out).not.toMatch(/evil|ev:|xml:base/);
    expect(out).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
  });
});

describe("хитрые случаи разбора", () => {
  it.each([
    ["регистр букв в имени тега", `<ScRiPt>alert(1)</ScRiPt>`],
    ["анимация с регистром", `<Animate attributeName="href" to="javascript:alert(1)"/><SET attributeName="xlink:href" to="javascript:alert(1)"/>`],
    ["приставки пространств имён", `<html:script xmlns:html="http://www.w3.org/1999/xhtml">alert(1)</html:script><x:foreignObject>alert(1)</x:foreignObject>`],
    ["комментарий внутри имени тега", `<scr<!-- -->ipt>alert(1)</script>`],
    ["комментарий внутри тега", `<rect <!-- x --> onload="alert(1)" width="1" height="1"/>`],
    ["обработчик через косую черту", `<rect/onload=alert(1) width="1" height="1"/>`],
    ["атрибут без кавычек", `<image href=javascript:alert(1) width=1 height=1/>`],
    ["приставка у href в другом регистре", `<image XLINK:HREF="javascript:alert(1)" xlink:HREF="https://evil.example/x" width="1" height="1"/>`],
    ["xlink:href на внешний адрес", `<use xlink:href="https://evil.example/s.svg#a"/><image xlink:href="//evil.example/x.png" width="1" height="1"/>`],
    ["&#x6A;avascript: в ссылке", `<image href="&#x6A;avascript:alert(1)" width="1" height="1"/><image href="&#x6a;&#x61;vascript:alert(1)" width="1" height="1"/>`],
    ["сущность без точки с запятой и пробелы внутри", `<image href="java&#x09;script:alert(1)" width="1" height="1"/><image href=" &#10;javascript:alert(1)" width="1" height="1"/>`],
    ["CDATA со скриптом внутри style", `<style><![CDATA[@import url(https://evil.example/a.css); .a{fill:url(https://evil.example/p)}]]></style>`],
    ["url() в стиле разным регистром и без кавычек", `<rect style="fill:URL(https://evil.example/p)" width="1" height="1"/><style>.b{fill:Url( //evil.example/p )}</style>`],
    ["незакрытый тег скрипта", `<rect width="1" height="1"/><script>alert(1)`],
    ["незакрытая кавычка", `<rect width="1" height="1" onload="alert(1)`],
    ["закрывающий тег не того элемента", `<g></script><script>alert(1)</g></script>`],
  ])("%s", (_name, body) => {
    const done = cleanSvg(svg(body));
    if (!done.ok) return;
    expect(done.svg).not.toMatch(/script|alert|evil|javascript|onload|@import|animate|<set|foreignObject/i);
  });

  it("незакрытый тег не прячет то, что после него, — разбор и запись совпадают", () => {
    const out = clean(svg(`<g id="a"><rect width="1" height="1"></g><text>после</text>`));
    expect(clean(out)).toBe(out);
    expect(out).toContain("после");
  });
});

describe("что не SVG — отказ", () => {
  it.each([
    ["пусто", ""],
    ["HTML", "<html><body><script>alert(1)</script></body></html>"],
    ["просто текст", "привет"],
  ])("%s", (_name, text) => {
    expect(cleanSvg(text)).toEqual({ ok: false, reason: "not_svg" });
  });

  it("больше предела — отказ по размеру", () => {
    const huge = svg(`<text>${"а".repeat(SVG_LAYERS_MAX_BYTES)}</text>`);
    expect(cleanSvg(huge)).toEqual({ ok: false, reason: "too_large" });
  });

  it("недописанный файл не роняет разбор", () => {
    const done = cleanSvg(`<svg xmlns="http://www.w3.org/2000/svg"><g id="a"><rect width="1" height="1"`);
    expect(done.ok).toBe(true);
  });
});

describe("рисунок сохраняется", () => {
  const scene = readFileSync("tests/fixtures/svg/scene.svg", "utf8");

  it("сложная сцена: маска, фильтры, картинки data:, use, живой текст", () => {
    const out = clean(scene);
    for (const part of [
      `id="layer-background"`,
      `mask="url(#hero-mask)"`,
      `<g id="layer-character" mask="url(#hero-mask)"><use href="#hero-image"/></g>`,
      `filter="url(#glow)"`,
      `stdDeviation="6"`,
      "Лесная сказка",
      "<tspan>Глава первая</tspan>",
      `stop-color="#ffd27a"`,
      `href="data:image/png;base64,`,
      `viewBox="0 0 1024 768"`,
    ]) {
      expect(out).toContain(part);
    }
  });

  it("повторная вычистка ничего не меняет", () => {
    const once = clean(scene);
    expect(clean(once)).toBe(once);
  });
});

describe("обходы проверки ссылок в значениях, которые браузер читает как CSS", () => {
  it.each(["filter", "mask", "fill", "stroke", "clip-path", "marker-start", "marker-mid", "marker-end"])(
    "%s: url, спрятанный за кодом CSS «\\75», — прочь",
    (name) => {
      const out = clean(svg(`<rect width="1" height="1" ${name}="\\75rl(https://evil.example/a)"/>`));
      expect(out).not.toMatch(/evil|\\/);
    },
  );

  it("обратная косая черта в любом атрибуте — атрибут прочь; в тексте — остаётся", () => {
    const out = clean(svg(`<rect width="1" height="1" id="a\\62" class="x\\y"/><text>C:\\путь</text>`));
    expect(out).not.toMatch(/id=|class=/);
    expect(out).toContain("C:\\путь");
  });

  it.each(["image-set(", "-webkit-image-set(", "image(", "cross-fade(", "element(", "paint(", "src("])(
    "функция %s в атрибуте и в стилях — прочь",
    (fn) => {
      const value = `${fn}'https://evil.example/a.png')`;
      const out = clean(svg(`<style>rect{fill:${value}}</style><rect width="1" height="1" fill="${value.replace(/'/g, "")}" style="stroke:${value}"/>`));
      expect(out).not.toContain("evil");
    },
  );
});

describe("корень не выходит за рамку редактора", () => {
  it("правила для хозяина теневого корня и его частей (:host, ::part, ::slotted) — прочь", () => {
    const out = clean(svg(`<style>:host{position:fixed}svg:host-context(body){width:9999px}::part(x){fill:red}::slotted(g){fill:red}rect{fill:blue}</style><rect width="1" height="1"/>`));
    expect(out).not.toMatch(/host|part|slotted/);
    expect(out).toContain("rect{fill:blue}");
  });
});

describe("что раньше терялось при сохранении", () => {
  it("pointer-events и switch с детьми остаются", () => {
    const out = clean(svg(`<switch><rect width="1" height="1" pointer-events="none"/><circle r="1"/></switch>`));
    expect(out).toContain(`<switch><rect width="1" height="1" pointer-events="none"/><circle r="1"/></switch>`);
  });
});
