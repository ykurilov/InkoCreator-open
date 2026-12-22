// Открытые документы (/offer, /privacy) живут в двух местах: страница и копия в docs/. Помощник собирает Markdown из
// страницы, а тесты сверяют его с файлом.
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const SITE = "https://studio.example.com";

const decode = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

export function pageMarkdown(Page: ComponentType): string {
  const html = renderToStaticMarkup(createElement(Page))
    .replace(/<!-- -->/g, "")
    .replace(/<a [^>]*class="offer__home"[\s\S]*?<\/a>/, "")
    .replace(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, (_, href: string, text: string) => {
      const url = href.startsWith("/") ? SITE + href : href;
      return url === `mailto:${text}` ? text : `[${text}](${url})`;
    });
  const blocks = [...html.matchAll(/<(h1|h2|p|li)[^>]*>([\s\S]*?)<\/\1>/g)].map(([, tag, inner]) => {
    const text = decode(inner!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    return { tag: tag!, line: tag === "h1" ? `# ${text}` : tag === "h2" ? `## ${text}` : tag === "li" ? `- ${text}` : text };
  });
  return `${blocks.map((block, i) => (i > 0 && !(block.tag === "li" && blocks[i - 1]!.tag === "li") ? `\n${block.line}` : block.line)).join("\n")}\n`;
}
