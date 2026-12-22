import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { launchBody } from "../helpers/generations";
import { animationsSettled } from "../helpers/viewer";

// Живая картинка редактора (specs/018-image-lightroom, этап 2): правка видна на картинке сразу — ползунок, кривая,
// «До», гистограмма, миниатюры стилей разные. Телефон без WebGL2 — тот же редактор на запасном пути (процессор).
// Совпадение экрана с файлом — photo-edit-parity.spec.ts; логика интерфейса — image-editor.spec.ts.
// PREVIEW_PHOTO=<путь> — живая проверка на настоящем фото: оно подставляется вместо картинки работы.

async function openEditor(page: Page, phone: boolean): Promise<Locator> {
  const unique = `glp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Кот на подоконнике" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });

  const photo = process.env.PREVIEW_PHOTO;
  if (photo) {
    // Фото вместо картинки работы, размеры работы — как у фото (длинная сторона 2048).
    const result = (await (await page.request.get(`/api/results/${id}`)).json()) as { previewUrl?: string };
    const { data: body, info } = await sharp(readFileSync(photo)).rotate().resize(2048, 2048, { fit: "inside" }).jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
    const previewPath = new URL(result.previewUrl!, "http://x").pathname;
    await page.route((url) => url.pathname === previewPath, (route) => route.fulfill({ contentType: "image/jpeg", body }));
    const resize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(resize);
      if (!value || typeof value !== "object") return value;
      const entries = Object.entries(value).map(([key, inner]) => [key, resize(inner)]);
      const object = Object.fromEntries(entries) as Record<string, unknown>;
      return object.id === id && "width" in object ? { ...object, width: info.width, height: info.height } : object;
    };
    await page.route("**/api/**", async (route) => {
      const response = await route.fetch();
      if (!(response.headers()["content-type"] ?? "").includes("json")) return route.fulfill({ response });
      await route.fulfill({ response, json: resize(await response.json()) });
    });
  }

  await page.goto(`/r/${id}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  if (phone) {
    await page.getByTestId("viewer-more").click();
    await page.getByRole("button", { name: "Редактировать" }).click();
  } else await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId("editor-picture")).toBeVisible();
  await expect(editor.locator(".lr-badge--wait")).toBeHidden({ timeout: 15_000 });
  await animationsSettled(page);
  return editor;
}

/** Средняя яркость того, что видно на картинке редактора (0–255). */
async function brightness(picture: Locator) {
  const { channels } = await sharp(await picture.screenshot()).stats();
  return 0.2126 * channels[0]!.mean + 0.7152 * channels[1]!.mean + 0.0722 * channels[2]!.mean;
}

/** Гистограмма нарисована (холст не пуст). */
const histogramDrawn = (editor: Locator) =>
  editor.getByTestId("editor-histogram").locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) painted += data[i]! > 0 ? 1 : 0;
    return painted;
  });

/** Миниатюры стилей, посчитанные на этой картинке: сколько их и сколько среди них разных. */
async function lookThumbs(editor: Locator) {
  const live = editor.locator(".look__thumb img[data-live]");
  const sources = await live.evaluateAll((images: HTMLImageElement[]) => images.map((image) => image.src));
  const bodies = await editor.page().evaluate(
    (urls) =>
      Promise.all(
        urls.map(async (url) => {
          const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
          let hash = 0;
          for (const byte of bytes) hash = (Math.imul(hash, 31) + byte) | 0;
          return `${bytes.length}:${hash}`;
        }),
      ),
    sources,
  );
  return { count: sources.length, distinct: new Set(bodies).size };
}

/** Палец ведёт ползунок вправо на треть длины. */
async function swipeRight(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = (i: number) => [{ x: box.x + box.width / 2 + (box.width * 0.3 * i) / 6, y: box.y + box.height / 2, id: 0 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(i) });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function shoot(page: Page, name: string) {
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
}

// Подмена ответов для живого фото не должна ловить запросы, оставшиеся после конца теста.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("компьютер: ползунок, кривая и «До» видны на картинке, гистограмма живая, миниатюры стилей разные", async ({ page }) => {
  const editor = await openEditor(page, false);
  const picture = editor.getByTestId("editor-picture");
  const start = await brightness(picture);
  await expect.poll(() => histogramDrawn(editor)).toBeGreaterThan(0);
  const histogramBefore = await editor.getByTestId("editor-histogram").locator("canvas").screenshot();
  await shoot(page, "desktop-start");

  // Экспозиция +1,5 ступени — картинка светлее, гистограмма другая; «\» — снова как было.
  const exposure = editor.getByTestId("adjust-exposure");
  await exposure.fill("150");
  await expect.poll(() => brightness(picture)).toBeGreaterThan(start + 15);
  await expect.poll(async () => Buffer.compare(await editor.getByTestId("editor-histogram").locator("canvas").screenshot(), histogramBefore)).not.toBe(0);
  await shoot(page, "desktop-exposure");
  await page.keyboard.down("\\");
  await expect(editor.getByTestId("editor-before-badge")).toBeVisible();
  await expect.poll(async () => Math.abs((await brightness(picture)) - start)).toBeLessThan(1.5);
  await page.keyboard.up("\\");
  await expect.poll(() => brightness(picture)).toBeGreaterThan(start + 15);

  // Кривая: точка выше прямой в тенях — картинка светлее, чем без неё.
  await exposure.dblclick();
  await expect.poll(async () => Math.abs((await brightness(picture)) - start)).toBeLessThan(1.5);
  await editor.getByTestId("sub-curve").click();
  const curve = editor.getByTestId("curve-box");
  await curve.scrollIntoViewIfNeeded();
  const box = (await curve.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.45);
  await expect(editor.getByTestId("curve-point-2")).toBeVisible();
  await expect.poll(() => brightness(picture)).toBeGreaterThan(start + 10);
  await shoot(page, "desktop-curve");

  // Стили: миниатюры посчитаны на этой картинке и все разные.
  await editor.getByTestId("editor-tool-looks").click();
  await expect.poll(async () => (await lookThumbs(editor)).count, { timeout: 15_000 }).toBe(13);
  expect((await lookThumbs(editor)).distinct).toBe(13);
  await editor.getByTestId("look-bw-contrast").click();
  // Ч/б: каналы на картинке сравнялись.
  await expect
    .poll(async () => {
      const [r, g, b] = (await sharp(await picture.screenshot()).stats()).channels.map((channel) => channel.mean);
      return Math.max(r!, g!, b!) - Math.min(r!, g!, b!);
    })
    .toBeLessThan(2);
  await shoot(page, "desktop-looks");
});

test("телефон без WebGL2: запасной путь — правка пальцем видна, гистограмма и миниатюры есть @phone-only @phone", async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return type === "webgl2" ? null : (original as (...args: unknown[]) => RenderingContext | null).call(this, type, ...rest);
    } as typeof original;
  });
  const editor = await openEditor(page, true);
  const picture = editor.getByTestId("editor-picture");
  const start = await brightness(picture);

  const exposure = editor.getByTestId("adjust-exposure");
  await swipeRight(page, exposure);
  await expect.poll(async () => Number(await exposure.inputValue())).toBeGreaterThan(50);
  await expect.poll(() => brightness(picture)).toBeGreaterThan(start + 10);

  await editor.getByTestId("histogram-toggle").tap();
  await expect.poll(() => histogramDrawn(editor)).toBeGreaterThan(0);
  await shoot(page, "phone-cpu-light");

  await editor.getByTestId("editor-group-looks").tap();
  await expect.poll(async () => (await lookThumbs(editor)).count, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
  expect((await lookThumbs(editor)).distinct).toBe((await lookThumbs(editor)).count);
  await shoot(page, "phone-cpu-looks");
});

test("телефон: WebGL2, ползунок пальцем — картинка светлее сразу @phone-only @phone", async ({ page }) => {
  const editor = await openEditor(page, true);
  const picture = editor.getByTestId("editor-picture");
  const start = await brightness(picture);
  const exposure = editor.getByTestId("adjust-exposure");
  await swipeRight(page, exposure);
  await expect.poll(() => brightness(picture)).toBeGreaterThan(start + 10);
  await shoot(page, "phone-gl-light");
});
