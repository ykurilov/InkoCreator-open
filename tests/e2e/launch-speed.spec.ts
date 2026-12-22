import net from "node:net";
import { expect, test } from "@playwright/test";

// Замер: от нажатия «Создать» до первой карточки запуска в ленте на медленной сети (как в удалённом регионе: ≈280 мс на круг,
// ≈2 Мбит/с). Не входит в обычный прогон: MEASURE_LAUNCH=1 pnpm playwright test tests/e2e/launch-speed.spec.ts --project=desktop
// Сеть — через свой прокси: эмуляция Chrome задерживает только начало запроса, а события ленты по открытому соединению
// пришли бы без задержки. Здесь каждый кусок в каждую сторону идёт 140 мс и не быстрее 2 Мбит/с.

const RUNS = 15;
const ONE_WAY_MS = 140;
const BYTES_PER_MS = 2_000_000 / 8 / 1000;

/** Труба с задержкой и пределом скорости: одна очередь на сторону, порядок кусков сохраняется. */
function slowPipe(from: net.Socket, to: net.Socket) {
  const queue: { at: number; chunk: Buffer | null }[] = [];
  let freeAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const drain = () => {
    timer = null;
    while (queue.length > 0 && queue[0]!.at <= Date.now()) {
      const { chunk } = queue.shift()!;
      if (chunk === null) to.destroy();
      else if (to.writable) to.write(chunk);
    }
    if (queue.length > 0) timer = setTimeout(drain, Math.max(1, queue[0]!.at - Date.now()));
  };
  const push = (chunk: Buffer | null) => {
    const now = Date.now();
    freeAt = Math.max(freeAt, now) + (chunk?.length ?? 0) / BYTES_PER_MS;
    queue.push({ at: freeAt + ONE_WAY_MS, chunk });
    timer ??= setTimeout(drain, Math.max(1, queue[0]!.at - now));
  };
  from.on("data", push);
  from.on("close", () => push(null));
  from.on("error", () => to.destroy());
}

async function slowProxy(target: number): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((client) => {
    const upstream = net.connect(target, "127.0.0.1");
    slowPipe(client, upstream);
    slowPipe(upstream, client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

test("замер: нажатие → карточка запуска в ленте", async ({ page }) => {
  test.skip(!process.env.MEASURE_LAUNCH, "только по запросу замера");
  test.setTimeout(240_000);
  const proxy = await slowProxy(Number(process.env.E2E_PORT ?? 3210));
  const base = `http://127.0.0.1:${proxy.port}`;
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post(`${base}/api/test/login`, { data: { email: `launch-speed-${unique}@test.local`, balance: 1_000_000 } });
  await page.goto(`${base}/`);
  await expect(page.getByTestId("balance")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Меньше вариантов" }).click();
  await expect(page.getByTestId("variant-count")).toHaveText("1/4");

  const prompt = page.getByLabel("Промпт");
  const run = page.getByTestId("run-button");
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    await prompt.fill(`Замер запуска ${i}`);
    await expect(run).toBeEnabled();
    const ms = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const cells = () => document.querySelectorAll(".feed-grid__cell").length;
          const before = cells();
          const button = document.querySelector<HTMLButtonElement>("[data-testid=run-button]")!;
          let start = 0;
          const observer = new MutationObserver(() => {
            if (cells() <= before) return;
            observer.disconnect();
            // До кадра, в котором карточка нарисована.
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
          });
          observer.observe(document.body, { childList: true, subtree: true });
          start = performance.now();
          button.click();
        }),
    );
    times.push(ms);
    // Следующий запуск — после ответа сервера: панель снова свободна.
    await expect(run).not.toHaveAttribute("aria-disabled", "true", { timeout: 30_000 });
  }
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  proxy.close();
  console.log(`LAUNCH_MS runs=${RUNS} median=${at(0.5).toFixed(0)} p90=${at(0.9).toFixed(0)} all=${times.map((t) => t.toFixed(0)).join(",")}`);
});
