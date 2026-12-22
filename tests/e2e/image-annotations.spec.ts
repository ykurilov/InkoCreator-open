import { expect, test, type Page } from "@playwright/test";
import { launchBody } from "../helpers/generations";

// Пометки старых работ (specs/020-image-annotations): вкладки «Пометки» в «Редакторе» больше нет (specs/022-brush-notes,
// пометки теперь в «Править кистью»). Работа, сохранённая с пометками, открывается как раньше: «Продолжить правку» —
// пометки видны и уходят в новый файл как были.

type Note = { kind: string; color: string; text?: string };

async function readyImage(page: Page, prefix: string): Promise<string> {
  const unique = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await page.request.post("/api/test/login", { data: { email: `${unique}@test.local`, balance: 100_000 } });
  const response = await page.request.post("/api/generations", { data: launchBody({ count: 1, prompt: "Кот на подоконнике" }) });
  expect(response.status()).toBe(201);
  const id = ((await response.json()) as { results: { id: string }[] }).results[0]!.id;
  await page.goto("/");
  await expect(page.getByTestId("card-ready")).toHaveCount(1, { timeout: 15_000 });
  return id;
}

const OLD_NOTES = [
  { id: "a", kind: "arrow", from: { x: 0.15, y: 0.3 }, to: { x: 0.55, y: 0.3 }, color: "yellow", width: 0.014 },
  { id: "b", kind: "text", at: { x: 0.1, y: 0.7 }, text: "Привет, кот!", color: "blue", size: 0.05 },
];

test("старая работа с пометками: вкладки «Пометки» нет, «Продолжить правку» показывает пометки и сохраняет их как были", async ({ page }) => {
  const source = await readyImage(page, "annot-old");
  const saved = await page.request.post("/api/image-edits", { data: { clientId: crypto.randomUUID(), sourceResultId: source, recipe: { v: 2, annotations: OLD_NOTES } } });
  expect(saved.status()).toBe(201);
  const edited = ((await saved.json()) as { result: { id: string } }).result.id;
  await expect.poll(async () => ((await (await page.request.get(`/api/results/${edited}`)).json()) as { status: string }).status, { timeout: 20_000 }).toBe("ready");

  await page.goto(`/r/${edited}`);
  await expect(page.getByTestId("viewer-image")).toHaveJSProperty("complete", true);
  await page.getByTestId("viewer-edit").click();
  const editor = page.getByTestId("image-editor");
  await expect(editor).toBeVisible();
  await expect(editor.locator(".editor__tool")).toHaveText(["Стили", "Настройка", "Выделения", "Кадр"]);
  await expect(editor.getByTestId("editor-tool-notes")).toHaveCount(0);
  const view = editor.getByTestId("annotation-view");
  await expect(view).toBeVisible();
  // Подпись нарисована шрифтом: у неё свои контуры.
  await expect.poll(async () => view.locator("path").count()).toBeGreaterThan(2);

  await editor.getByTestId("editor-tool-adjust").click();
  await editor.getByTestId("adjust-exposure").fill("30");
  const answer = page.waitForResponse((r) => r.url().endsWith("/api/image-edits") && r.request().method() === "POST");
  await editor.getByTestId("editor-save").click();
  const response = await answer;
  expect(response.status()).toBe(201);
  const notes = (response.request().postDataJSON() as { recipe: { annotations: Note[] } }).recipe.annotations;
  expect(notes.map((n) => [n.kind, n.color])).toEqual([
    ["arrow", "yellow"],
    ["text", "blue"],
  ]);
  expect(notes[1]!.text).toBe("Привет, кот!");
});
