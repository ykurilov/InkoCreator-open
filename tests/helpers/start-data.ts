import type { Page } from "@playwright/test";
import { INLINE_BOOTSTRAP_ID, PARKED_START_KEY } from "@shared/inline-bootstrap";

type StartBody = { feed: { items: Array<{ id: string } & Record<string, unknown>>; nextCursor: string | null } } & Record<string, unknown>;

const INLINE_TAG = new RegExp(`(<script type="application/json" id="${INLINE_BOOTSTRAP_ID}">)([\\s\\S]*?)(</script>)`);

/** Как server/http/studio-page.ts inlineJson: JSON, который не закроет тег script. */
const inlineJson = (value: unknown) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * Подменить стартовый ответ там, откуда его возьмёт клиент: вошедшему с отметкой браузера он приходит в самой странице
 * студии (server/http/studio-page.ts), иначе — запросом /api/bootstrap (первый заход, старт не успел к концу страницы).
 */
export async function editStartData(page: Page, edit: (body: StartBody) => StartBody) {
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch();
    const html = await response.text();
    const match = INLINE_TAG.exec(html);
    const inline = match ? (JSON.parse(match[2]!) as StartBody | Record<string, unknown>) : null;
    if (!match || !inline || PARKED_START_KEY in inline) return route.fulfill({ response, body: html });
    const headers = { ...response.headers() };
    delete headers["content-encoding"];
    delete headers["content-length"];
    await route.fulfill({ response, headers, body: html.replace(INLINE_TAG, (_all, open: string, _json, close: string) => `${open}${inlineJson(edit(inline as StartBody))}${close}`) });
  });
  await page.route("**/api/bootstrap**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: edit((await response.json()) as StartBody) });
  });
}
