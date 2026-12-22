import { expect, test } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Размер картинки ленты (миниатюра 480, средний 960 или превью 1600) выбирается по настоящей ширине карточки, а не по доле окна.
// Экран с промежуточным масштабом 1,5: сужение окна меняет ширину ленты и число колонок, но уже показанные
// картинки не грузятся заново другим размером.

test.use({ deviceScaleFactor: 1.5 });

for (const width of [1500, 2000]) {
  test(`масштаб 1,5, окно ${width}: сужение окна не грузит картинки ленты другим размером`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const email = `feed-size-${width}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@test.local`;
    await page.request.post("/api/test/login", { data: { email, balance: 1_000_000 } });
    for (const aspect of ["1:1", "16:9", "9:16"] as const) {
      expect((await page.request.post("/api/generations", { data: launchBody({ count: 4, aspect }) })).status()).toBe(201);
    }
    const requested: string[] = [];
    // Картинки, которые ещё грузятся. Ждать «тишины в сети» нельзя: поток событий (/api/events) открыт всегда.
    const loading = new Set<object>();
    page.on("request", (request) => {
      if (!request.url().includes("/files/")) return;
      requested.push(request.url());
      loading.add(request);
    });
    page.on("requestfinished", (request) => loading.delete(request));
    page.on("requestfailed", (request) => loading.delete(request));
    await page.goto("/");
    await expect(page.getByTestId("card-ready")).toHaveCount(12, { timeout: 20_000 });
    await expect(page.getByTestId("card-pending")).toHaveCount(0);
    await expect(page.locator(".card-media__img.is-loaded")).toHaveCount(12);
    const columnsBefore = await page.getByTestId("feed").getAttribute("data-columns");
    // Каждой работе — одна картинка одного размера, не две. У размеров работы общий id файла
    // (u/<человек>/<thumb|middle|preview>/<id файла>.webp), а не id работы.
    const images = page.locator("[data-result-id] .card-media__img");
    const shownFiles = () => images.evaluateAll((all) => all.map((image) => (image as HTMLImageElement).currentSrc));
    const filesBefore = await shownFiles();
    const shown = filesBefore.map((src) => /\/(?:thumb|middle|preview)\/([^/.?]+)\./.exec(src)?.[1] ?? "");
    expect(shown.filter(Boolean)).toHaveLength(12);
    const filesOf = (fileId: string) => requested.filter((url) => url.includes(`/${fileId}.`));
    for (const id of shown) expect(filesOf(id), `работа ${id}`).toHaveLength(1);

    const cellWidth = () => page.locator(".feed-grid__cell").first().evaluate((cell) => cell.getBoundingClientRect().width);
    const wide = await cellWidth();
    await page.setViewportSize({ width: width - 480, height: 1000 });
    // Лента перестроилась под узкое окно; браузер выбирает файл картинки при раскладке — после двух кадров выбор сделан,
    // и всё, что он решил догрузить, догружено.
    await expect.poll(cellWidth).toBeLessThan(wide);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // Размер выбирает и код по ширине карточки (после измерения): ждём, пока догружено и новых запросов картинок
    // между проверками нет.
    let seen = -1;
    await expect
      .poll(
        () => {
          const settled = loading.size === 0 && requested.length === seen;
          seen = requested.length;
          return settled;
        },
        { message: "картинки ленты догружены", intervals: [250] },
      )
      .toBe(true);
    expect(await shownFiles(), "у картинок те же файлы").toEqual(filesBefore);
    if (width === 1500) expect(await page.getByTestId("feed").getAttribute("data-columns")).not.toBe(columnsBefore);
    await expect(page.locator(".card-media__img.is-loaded")).toHaveCount(12);
    for (const id of shown) expect(filesOf(id), `работа ${id} загрузилась заново`).toHaveLength(1);
  });
}
